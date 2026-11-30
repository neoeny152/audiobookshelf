const { expect } = require('chai')
const { Sequelize } = require('sequelize')
const sinon = require('sinon')

const Database = require('../../../server/Database')
const CollectionController = require('../../../server/controllers/CollectionController')
const Logger = require('../../../server/Logger')
const SocketAuthority = require('../../../server/SocketAuthority')
const RssFeedManager = require('../../../server/managers/RssFeedManager')

function fakeRes() {
  const res = {}
  res.sendStatus = sinon.spy(() => res)
  res.status = sinon.spy(() => res)
  res.send = sinon.spy(() => res)
  res.json = sinon.spy(() => res)
  return res
}

describe('CollectionController - middleware', () => {
  const collection = { id: 'col1', libraryId: 'lib1' }

  beforeEach(() => {
    sinon.stub(Logger, 'warn')
    sinon.stub(Database, 'collectionModel').get(() => ({ findByPk: async (id) => (id === collection.id ? collection : null) }))
  })

  afterEach(() => {
    sinon.restore()
  })

  function user(perms) {
    return { username: 'u', canUpdate: false, canDelete: false, checkCanAccessLibrary: () => true, ...perms }
  }

  it('rejects removing a book without update permission', async () => {
    const res = fakeRes()
    const next = sinon.spy()
    await CollectionController.middleware({ method: 'DELETE', params: { id: 'col1', bookId: 'book1' }, user: user({ canDelete: true }) }, res, next)
    expect(res.sendStatus.calledWith(403)).to.be.true
    expect(next.called).to.be.false
  })

  it('allows removing a book with update permission', async () => {
    const res = fakeRes()
    const next = sinon.spy()
    await CollectionController.middleware({ method: 'DELETE', params: { id: 'col1', bookId: 'book1' }, user: user({ canUpdate: true }) }, res, next)
    expect(next.calledOnce).to.be.true
  })

  it('still requires delete permission to delete the collection', async () => {
    const res = fakeRes()
    const next = sinon.spy()
    await CollectionController.middleware({ method: 'DELETE', params: { id: 'col1' }, user: user({ canUpdate: true }) }, res, next)
    expect(res.sendStatus.calledWith(403)).to.be.true
    expect(next.called).to.be.false
  })

  it('allows reads without update/delete permission', async () => {
    const res = fakeRes()
    const next = sinon.spy()
    await CollectionController.middleware({ method: 'GET', params: { id: 'col1' }, user: user({}) }, res, next)
    expect(next.calledOnce).to.be.true
  })
})

describe('CollectionController - responses filtered by user access', () => {
  let library, openItem, otherOpenItem, restrictedItem, user, collection
  let savedClients, editorSocket, adminSocket, otherLibrarySocket, onlyRestrictedSocket, unauthSocket

  function fakeSocket() {
    return { emit: sinon.spy() }
  }

  function makeUser(username, permissions) {
    return Database.userModel.create({
      username,
      type: 'user',
      isActive: true,
      permissions: {
        download: true,
        update: true,
        delete: true,
        upload: false,
        accessAllLibraries: true,
        accessAllTags: true,
        accessExplicitContent: true,
        selectedTagsNotAccessible: false,
        librariesAccessible: [],
        itemTagsSelected: [],
        ...permissions
      }
    })
  }

  async function createBookItem(lib, folder, title, tags = []) {
    const book = await Database.bookModel.create({ title, audioFiles: [], tags, narrators: [], genres: [], chapters: [] })
    return Database.libraryItemModel.create({ libraryFiles: [], mediaId: book.id, mediaType: 'book', libraryId: lib.id, libraryFolderId: folder.id })
  }

  beforeEach(async () => {
    global.ServerSettings = {}
    Database.sequelize = new Sequelize({ dialect: 'sqlite', storage: ':memory:', logging: false })
    Database.sequelize.uppercaseFirst = (str) => (str ? `${str[0].toUpperCase()}${str.substr(1)}` : '')
    await Database.buildModels()

    sinon.stub(Logger, 'info')
    sinon.stub(Logger, 'debug')
    sinon.stub(Logger, 'warn')
    sinon.stub(Logger, 'error')

    library = await Database.libraryModel.create({ name: 'Lib', mediaType: 'book' })
    const folder = await Database.libraryFolderModel.create({ path: '/lib', libraryId: library.id })
    openItem = await createBookItem(library, folder, 'Open Book', ['ok'])
    otherOpenItem = await createBookItem(library, folder, 'Other Open Book', ['ok'])
    restrictedItem = await createBookItem(library, folder, 'Restricted Book', ['secret'])

    user = await makeUser('editor', { accessAllTags: false, selectedTagsNotAccessible: true, itemTagsSelected: ['secret'] })
    const admin = await makeUser('admin', {})
    const otherLibraryUser = await makeUser('other', { accessAllLibraries: false, librariesAccessible: ['some-other-library'] })
    const onlySecretUser = await makeUser('secretonly', { accessAllTags: false, selectedTagsNotAccessible: false, itemTagsSelected: ['nothing-matches'] })

    editorSocket = fakeSocket()
    adminSocket = fakeSocket()
    otherLibrarySocket = fakeSocket()
    onlyRestrictedSocket = fakeSocket()
    unauthSocket = fakeSocket()
    savedClients = SocketAuthority.clients
    SocketAuthority.clients = {
      s1: { id: 's1', socket: editorSocket, user },
      s2: { id: 's2', socket: adminSocket, user: admin },
      s3: { id: 's3', socket: otherLibrarySocket, user: otherLibraryUser },
      s4: { id: 's4', socket: onlyRestrictedSocket, user: onlySecretUser },
      s5: { id: 's5', socket: unauthSocket }
    }

    collection = await Database.collectionModel.create({ libraryId: library.id, name: 'Col' })
    await Database.collectionBookModel.create({ collectionId: collection.id, bookId: restrictedItem.mediaId, order: 1 })
  })

  afterEach(async () => {
    SocketAuthority.clients = savedClients
    sinon.restore()
    await Database.sequelize.sync({ force: true })
  })

  const bookIds = (json) => json.books.map((b) => b.id).sort()

  it('addBook response and socket events omit restricted books per user', async () => {
    const res = fakeRes()
    await CollectionController.addBook({ user, collection, body: { id: openItem.id } }, res)

    expect(bookIds(res.json.firstCall.args[0])).to.deep.equal([openItem.id])

    // Requester's own socket gets the same filtered list as the HTTP response
    expect(editorSocket.emit.calledOnce).to.be.true
    expect(editorSocket.emit.firstCall.args[0]).to.equal('collection_updated')
    expect(bookIds(editorSocket.emit.firstCall.args[1])).to.deep.equal([openItem.id])
    // Unrestricted user gets everything
    expect(bookIds(adminSocket.emit.firstCall.args[1])).to.deep.equal([openItem.id, restrictedItem.id].sort())
    // No library access, restricted from every book, or unauthenticated: nothing
    expect(otherLibrarySocket.emit.called).to.be.false
    expect(onlyRestrictedSocket.emit.called).to.be.false
    expect(unauthSocket.emit.called).to.be.false
  })

  it('collection_updated is not sent to a user restricted from every book', async () => {
    const res = fakeRes()
    await CollectionController.update({ user, collection, body: { name: 'Renamed' } }, res)
    expect(editorSocket.emit.called).to.be.false
    expect(adminSocket.emit.firstCall.args[1].name).to.equal('Renamed')
    expect(bookIds(adminSocket.emit.firstCall.args[1])).to.deep.equal([restrictedItem.id])
  })

  it('collection_removed is filtered per user', async () => {
    await Database.collectionBookModel.create({ collectionId: collection.id, bookId: openItem.mediaId, order: 2 })
    sinon.stub(RssFeedManager, 'closeFeedForEntityId').resolves()
    const res = fakeRes()
    await CollectionController.delete({ user, collection }, res)
    expect(res.sendStatus.calledWith(200)).to.be.true
    expect(editorSocket.emit.firstCall.args[0]).to.equal('collection_removed')
    expect(bookIds(editorSocket.emit.firstCall.args[1])).to.deep.equal([openItem.id])
    expect(bookIds(adminSocket.emit.firstCall.args[1])).to.have.length(2)
    expect(otherLibrarySocket.emit.called).to.be.false
  })

  it('addBatch and removeBatch responses omit restricted books', async () => {
    let res = fakeRes()
    await CollectionController.addBatch({ user, collection, body: { books: [openItem.id, otherOpenItem.id] } }, res)
    expect(bookIds(res.json.firstCall.args[0])).to.deep.equal([openItem.id, otherOpenItem.id].sort())

    res = fakeRes()
    await CollectionController.removeBatch({ user, collection, body: { books: [otherOpenItem.id] } }, res)
    expect(bookIds(res.json.firstCall.args[0])).to.deep.equal([openItem.id])
  })

  it('update and removeBook return an empty book list when every book is restricted', async () => {
    let res = fakeRes()
    await CollectionController.update({ user, collection, body: { name: 'Renamed' } }, res)
    let json = res.json.firstCall.args[0]
    expect(json.id).to.equal(collection.id)
    expect(json.name).to.equal('Renamed')
    expect(json.books).to.deep.equal([])

    res = fakeRes()
    await CollectionController.removeBook({ user, collection, params: { bookId: openItem.id } }, res)
    json = res.json.firstCall.args[0]
    expect(json.id).to.equal(collection.id)
    expect(json.books).to.deep.equal([])
  })

  it('create response omits restricted books', async () => {
    const res = fakeRes()
    await CollectionController.create({ user, body: { libraryId: library.id, name: 'New', books: [openItem.id, restrictedItem.id] } }, res)
    expect(bookIds(res.json.firstCall.args[0])).to.deep.equal([openItem.id])
    expect(editorSocket.emit.firstCall.args[0]).to.equal('collection_added')
    expect(bookIds(editorSocket.emit.firstCall.args[1])).to.deep.equal([openItem.id])
    expect(bookIds(adminSocket.emit.firstCall.args[1])).to.have.length(2)
    expect(otherLibrarySocket.emit.called).to.be.false
  })
})

describe('CollectionController - concurrent adds (upstream #5716)', () => {
  /** @type {import('../../../server/models/Collection')} */
  let collection
  /** @type {import('../../../server/models/LibraryItem')} */
  let libraryItem

  beforeEach(async () => {
    global.ServerSettings = {}
    Database.sequelize = new Sequelize({ dialect: 'sqlite', storage: ':memory:', logging: false })
    Database.sequelize.uppercaseFirst = (str) => (str ? `${str[0].toUpperCase()}${str.substr(1)}` : '')
    await Database.buildModels()

    sinon.stub(Logger, 'info')
    sinon.stub(Logger, 'debug')
    sinon.stub(Logger, 'warn')
    sinon.stub(Logger, 'error')

    const library = await Database.libraryModel.create({ name: 'Test Library', mediaType: 'book' })
    const libraryFolder = await Database.libraryFolderModel.create({ path: '/test-lib', libraryId: library.id })
    const book = await Database.bookModel.create({ title: 'Test Book', audioFiles: [], tags: [], narrators: [], genres: [], chapters: [] })
    libraryItem = await Database.libraryItemModel.create({
      path: '/test-lib/book',
      isFile: false,
      libraryFiles: [],
      mediaId: book.id,
      mediaType: 'book',
      libraryId: library.id,
      libraryFolderId: libraryFolder.id
    })
    collection = await Database.collectionModel.create({ name: 'Test Collection', libraryId: library.id })
    await Database.collectionBookModel.create({ collectionId: collection.id, bookId: book.id, order: 1 })
  })

  afterEach(async () => {
    sinon.restore()
    await Database.sequelize.sync({ force: true })
  })

  it('does not throw when the collectionBook link already exists', async () => {
    sinon.stub(collection, 'getCollectionBooks').resolves([])

    const res = {
      statusCode: null,
      body: null,
      status(code) {
        this.statusCode = code
        return this
      },
      send(body) {
        this.body = body
        return this
      },
      json(body) {
        this.body = body
        return this
      }
    }

    await CollectionController.addBook({ body: { id: libraryItem.id }, collection, user: { id: 'user-id' } }, res)

    expect(res.statusCode).to.equal(400)
    expect(res.body).to.equal('Book already in collection')
    const links = await Database.collectionBookModel.findAll({ where: { collectionId: collection.id, bookId: libraryItem.mediaId } })
    expect(links).to.have.lengthOf(1)
  })

  it('does not throw when a batch includes a book already in the collection', async () => {
    const book = await Database.bookModel.create({ title: 'Second Book', audioFiles: [], tags: [], narrators: [], genres: [], chapters: [] })
    const secondItem = await Database.libraryItemModel.create({
      path: '/test-lib/book-2',
      isFile: false,
      libraryFiles: [],
      mediaId: book.id,
      mediaType: 'book',
      libraryId: libraryItem.libraryId,
      libraryFolderId: libraryItem.libraryFolderId
    })
    sinon.stub(collection, 'getCollectionBooks').resolves([])

    const res = {
      statusCode: null,
      body: null,
      status(code) {
        this.statusCode = code
        return this
      },
      send(body) {
        this.body = body
        return this
      },
      json(body) {
        this.body = body
        return this
      }
    }

    await CollectionController.addBatch({ body: { books: [libraryItem.id, secondItem.id] }, collection, user: { id: 'user-id' } }, res)

    const existingLinks = await Database.collectionBookModel.findAll({ where: { collectionId: collection.id, bookId: libraryItem.mediaId } })
    expect(existingLinks).to.have.lengthOf(1)
    const newLinks = await Database.collectionBookModel.findAll({ where: { collectionId: collection.id, bookId: secondItem.mediaId } })
    expect(newLinks).to.have.lengthOf(1)
  })
})
