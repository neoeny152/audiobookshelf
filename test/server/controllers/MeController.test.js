const { expect } = require('chai')
const { Sequelize } = require('sequelize')
const sinon = require('sinon')

const Database = require('../../../server/Database')
const MeController = require('../../../server/controllers/MeController')
const Logger = require('../../../server/Logger')
const SocketAuthority = require('../../../server/SocketAuthority')

function fakeRes() {
  const res = {}
  res.sendStatus = sinon.spy(() => res)
  res.status = sinon.spy(() => res)
  res.send = sinon.spy(() => res)
  res.json = sinon.spy(() => res)
  return res
}

describe('MeController - media progress access checks', () => {
  let library, otherLibrary, openItem, restrictedItem, podcastItem, episode, user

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
    sinon.stub(SocketAuthority, 'clientEmitter')

    library = await Database.libraryModel.create({ name: 'Lib', mediaType: 'book' })
    const folder = await Database.libraryFolderModel.create({ path: '/lib', libraryId: library.id })
    otherLibrary = await Database.libraryModel.create({ name: 'Pods', mediaType: 'podcast' })
    const otherFolder = await Database.libraryFolderModel.create({ path: '/pods', libraryId: otherLibrary.id })

    openItem = await createBookItem(library, folder, 'Open Book', ['ok'])
    restrictedItem = await createBookItem(library, folder, 'Restricted Book', ['secret'])

    const podcast = await Database.podcastModel.create({ title: 'Pod', tags: [], genres: [], autoDownloadEpisodes: false })
    podcastItem = await Database.libraryItemModel.create({ libraryFiles: [], mediaId: podcast.id, mediaType: 'podcast', libraryId: otherLibrary.id, libraryFolderId: otherFolder.id })
    episode = await Database.podcastEpisodeModel.create({
      podcastId: podcast.id,
      title: 'Ep',
      index: 1,
      audioFile: { ino: 'ep', metadata: { filename: 'ep.mp3', ext: '.mp3', path: '/Pod/ep.mp3', relPath: 'ep.mp3' } }
    })

    user = await Database.userModel.create({
      username: 'restricted',
      type: 'user',
      isActive: true,
      permissions: {
        download: true,
        update: false,
        delete: false,
        upload: false,
        accessAllLibraries: false,
        accessAllTags: false,
        accessExplicitContent: true,
        selectedTagsNotAccessible: true,
        librariesAccessible: [library.id],
        itemTagsSelected: ['secret']
      }
    })
    user.mediaProgresses = []
  })

  afterEach(async () => {
    sinon.restore()
    await Database.sequelize.sync({ force: true })
  })

  const progressCount = () => Database.mediaProgressModel.count({ where: { userId: user.id } })

  it('createUpdateMediaProgress returns 403 for a tag-restricted book', async () => {
    const res = fakeRes()
    await MeController.createUpdateMediaProgress({ user, params: { libraryItemId: restrictedItem.id }, body: { currentTime: 10, duration: 100 } }, res)
    expect(res.status.calledWith(403)).to.be.true
    expect(await progressCount()).to.equal(0)
  })

  it('createUpdateMediaProgress returns 403 for an episode in an inaccessible library', async () => {
    const res = fakeRes()
    await MeController.createUpdateMediaProgress({ user, params: { libraryItemId: podcastItem.id, episodeId: episode.id }, body: { currentTime: 10, duration: 100 } }, res)
    expect(res.status.calledWith(403)).to.be.true
    expect(await progressCount()).to.equal(0)
  })

  it('createUpdateMediaProgress still saves progress for accessible books', async () => {
    const res = fakeRes()
    await MeController.createUpdateMediaProgress({ user, params: { libraryItemId: openItem.id }, body: { currentTime: 10, duration: 100 } }, res)
    expect(res.sendStatus.calledWith(200)).to.be.true
    expect(await progressCount()).to.equal(1)
  })

  it('batchUpdateMediaProgress skips restricted items and saves the rest', async () => {
    const res = fakeRes()
    await MeController.batchUpdateMediaProgress({ user, body: [{ libraryItemId: restrictedItem.id, currentTime: 5 }, { libraryItemId: openItem.id, currentTime: 5 }] }, res)
    expect(res.sendStatus.calledWith(200)).to.be.true
    const rows = await Database.mediaProgressModel.findAll({ where: { userId: user.id } })
    expect(rows.map((r) => r.extraData.libraryItemId)).to.deep.equal([openItem.id])
  })

  it('items-in-progress omits items the user can no longer access', async () => {
    for (const item of [openItem, restrictedItem]) {
      await Database.mediaProgressModel.create({ userId: user.id, mediaItemId: item.mediaId, mediaItemType: 'book', duration: 100, currentTime: 10, extraData: { libraryItemId: item.id } })
    }
    user.mediaProgresses = await Database.mediaProgressModel.findAll({ where: { userId: user.id } })

    const res = fakeRes()
    await MeController.getAllLibraryItemsInProgress({ user, query: {} }, res)
    expect(res.json.calledOnce).to.be.true
    expect(res.json.firstCall.args[0].libraryItems.map((li) => li.id)).to.deep.equal([openItem.id])
  })
})

describe('MeController - items-in-progress on large podcasts (#5677)', () => {
  let user, podA, podB, bookItem

  async function createPodcastItem(lib, folder, title) {
    const podcast = await Database.podcastModel.create({ title, tags: [], genres: [], autoDownloadEpisodes: false })
    const episodes = []
    for (let i = 0; i < 3; i++) {
      const metadata = { filename: `ep${i}.mp3`, ext: '.mp3', path: `/pods/${title}/ep${i}.mp3`, relPath: `ep${i}.mp3`, size: 1000 + i }
      episodes.push({ podcastId: podcast.id, title: `${title} ep ${i}`, index: i, audioFile: { ino: `${title}-${i}`, metadata } })
    }
    const libraryItem = await Database.libraryItemModel.create({ libraryFiles: [], mediaId: podcast.id, mediaType: 'podcast', libraryId: lib.id, libraryFolderId: folder.id, path: `/pods/${title}`, relPath: title })
    return { libraryItem, episodes: await Database.podcastEpisodeModel.bulkCreate(episodes) }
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

    const podLib = await Database.libraryModel.create({ name: 'Pods', mediaType: 'podcast' })
    const podFolder = await Database.libraryFolderModel.create({ path: '/pods', libraryId: podLib.id })
    const bookLib = await Database.libraryModel.create({ name: 'Books', mediaType: 'book' })
    const bookFolder = await Database.libraryFolderModel.create({ path: '/books', libraryId: bookLib.id })

    podA = await createPodcastItem(podLib, podFolder, 'PodA')
    podB = await createPodcastItem(podLib, podFolder, 'PodB')
    const book = await Database.bookModel.create({ title: 'A Book', audioFiles: [], tags: [], narrators: [], genres: [], chapters: [] })
    bookItem = await Database.libraryItemModel.create({ libraryFiles: [], mediaId: book.id, mediaType: 'book', libraryId: bookLib.id, libraryFolderId: bookFolder.id })

    user = await Database.userModel.create({
      username: 'listener',
      type: 'user',
      isActive: true,
      permissions: { download: true, update: false, delete: false, upload: false, accessAllLibraries: true, accessAllTags: true, accessExplicitContent: true, librariesAccessible: [], itemTagsSelected: [] }
    })

    const progresses = [
      { item: podA.libraryItem, episode: podA.episodes[0], lastUpdate: 1000 },
      { item: podA.libraryItem, episode: podA.episodes[2], lastUpdate: 3000 },
      { item: podB.libraryItem, episode: podB.episodes[0], lastUpdate: 2000 },
      { item: podB.libraryItem, episode: podB.episodes[1], lastUpdate: 500, isFinished: true },
      { item: bookItem, lastUpdate: 2500 }
    ]
    for (const p of progresses) {
      const progress = await Database.mediaProgressModel.create({
        userId: user.id,
        mediaItemId: p.episode ? p.episode.id : p.item.mediaId,
        mediaItemType: p.episode ? 'podcastEpisode' : 'book',
        duration: 100,
        currentTime: 10,
        isFinished: !!p.isFinished,
        extraData: { libraryItemId: p.item.id, progress: 0.1 }
      })
      // Sequelize always stamps updatedAt on create, so set it directly for a stable order
      await Database.sequelize.query('UPDATE mediaProgresses SET updatedAt = :updatedAt WHERE id = :id', { replacements: { updatedAt: new Date(p.lastUpdate).toISOString().replace('T', ' ').replace('Z', ' +00:00'), id: progress.id } })
    }
    user.mediaProgresses = await Database.mediaProgressModel.findAll({ where: { userId: user.id } })
  })

  afterEach(async () => {
    sinon.restore()
    await Database.sequelize.sync({ force: true })
  })

  async function getItemsInProgress(query = {}) {
    const res = fakeRes()
    await MeController.getAllLibraryItemsInProgress({ user, query }, res)
    return res.json.firstCall.args[0].libraryItems
  }

  it('lists the in-progress episodes with the episode count and size of the whole podcast', async () => {
    const libraryItems = await getItemsInProgress()
    expect(libraryItems.map((li) => li.recentEpisode?.id || null)).to.deep.equal([podA.episodes[2].id, null, podB.episodes[0].id, podA.episodes[0].id])
    for (const li of libraryItems.filter((l) => l.mediaType === 'podcast')) {
      expect(li.media.numEpisodes).to.equal(3)
      expect(li.media.size).to.equal(1000 + 1001 + 1002)
      expect(li.recentEpisode.libraryItemId).to.equal(li.id)
    }
  })

  it('skips the progress of a deleted episode and counts an episode without audio file as size 0', async () => {
    await Database.podcastEpisodeModel.update({ audioFile: null }, { where: { id: podA.episodes[1].id } })
    await Database.podcastEpisodeModel.destroy({ where: { id: podB.episodes[0].id } })

    const libraryItems = await getItemsInProgress()
    expect(libraryItems.map((li) => li.recentEpisode?.id || null)).to.deep.equal([podA.episodes[2].id, null, podA.episodes[0].id])
    expect(libraryItems[0].media).to.include({ numEpisodes: 3, size: 1000 + 1002 })
  })

  it('respects the limit query', async () => {
    const libraryItems = await getItemsInProgress({ limit: '2' })
    expect(libraryItems.map((li) => li.progressLastUpdate)).to.deep.equal([3000, 2500])
  })

  it('loads the items without joining every podcast episode', async () => {
    const findAll = sinon.spy(Database.libraryItemModel, 'findAll')
    await getItemsInProgress()
    expect(findAll.calledOnce).to.be.true
    const podcastInclude = findAll.firstCall.args[0].include.find((include) => include.model === Database.podcastModel)
    expect(podcastInclude.include).to.be.undefined
  })
})
