const { expect } = require('chai')
const { getItemHealth } = require('../../../server/utils/itemHealth')
const { Sequelize } = require('sequelize')
const sinon = require('sinon')
const os = require('os')
const Path = require('path')
const fs = require('fs')
const EventEmitter = require('events')

const Database = require('../../../server/Database')
const ApiRouter = require('../../../server/routers/ApiRouter')
const ApiCacheManager = require('../../../server/managers/ApiCacheManager')
const Auth = require('../../../server/Auth')
const Logger = require('../../../server/Logger')
const SocketAuthority = require('../../../server/SocketAuthority')
const TaskManager = require('../../../server/managers/TaskManager')
const LibraryScanner = require('../../../server/scanner/LibraryScanner')
const ChapterbotEpubManager = require('../../../server/managers/ChapterbotEpubManager')
const chapterSnap = require('../../../server/utils/chapterSnap')
const chapterSnapRunner = require('../../../server/utils/chapterSnapRunner')
const AutoPipelineManager = require('../../../server/managers/AutoPipelineManager')
const { defaultAutoPipelineSettings } = require('../../../server/utils/autoPipeline/settings')
const chapterPlan = require('../../../server/utils/autoPipeline/chapterPlan')
const chapterbotSpeech = require('../../../server/utils/chapterbotSpeech')

const { AutoPipelineManager: ManagerClass } = AutoPipelineManager

const ASIN = 'B08BX5HZ5M'
const FILE_SEC = 1000
const T = FILE_SEC * 4
/** the real chapter starts of the book (Audible), none at a file joint */
const BOOK_STARTS = [0, 600, 1500, 2300, 3200]
const BOOK_TITLES = ['Opening Credits', 'Chapter 1', 'Chapter 2', 'Chapter 3', 'Chapter 4']
const OLD_MTIME = new Date('2020-01-01T00:00:00Z')

function audibleChapters({ starts = BOOK_STARTS, runtimeMs = T * 1000, titles = BOOK_TITLES, intro = 0, outro = 0, isAccurate = true } = {}) {
  return {
    asin: ASIN,
    chapters: starts.map((s, i) => ({ title: titles[i], startOffsetMs: s * 1000, startOffsetSec: s, lengthMs: ((i + 1 < starts.length ? starts[i + 1] : runtimeMs / 1000) - s) * 1000 })),
    runtimeLengthMs: runtimeMs,
    runtimeLengthSec: runtimeMs / 1000,
    brandIntroDurationMs: intro,
    brandOutroDurationMs: outro,
    isAccurate
  }
}

function candidate(overrides = {}) {
  return {
    title: 'Dungeon Crawler Carl',
    subtitle: null,
    author: 'Matt Dinniman',
    narrator: 'Jeff Hays',
    publisher: 'Soundbooth Theater',
    description: 'A man, his ex-girlfriend’s cat, and a dungeon.',
    cover: null,
    asin: ASIN,
    duration: T / 60,
    series: [{ series: 'Dungeon Crawler Carl', sequence: '1' }],
    ...overrides
  }
}

describe('AutoPipelineManager', () => {
  let manager
  let clock
  let root
  let metadataDir
  let itemDir
  let libraryId
  let folderId
  let apiRouter
  let bookFinder
  let speech
  let speechClient
  let epub
  let emitted
  let detectCalls
  let pauses

  /** Fake ffmpeg silencedetect: a 2.5 s pause around every pause start in `pauses` (book time) */
  function detect({ path, startSec, durationSec }) {
    detectCalls++
    // every book is part0..part3.mp3 of FILE_SEC each
    const track = { offset: Number(/part(\d)\.mp3$/.exec(path)[1]) * FILE_SEC }
    const lines = []
    for (const [s, e] of pauses) {
      const ls = s - track.offset - startSec
      const le = e - track.offset - startSec
      if (le <= 0 || ls >= durationSec) continue
      lines.push(`[silencedetect @ 0x1] silence_start: ${ls.toFixed(4)}`)
      lines.push(`[silencedetect @ 0x1] silence_end: ${le.toFixed(4)} | silence_duration: ${(le - ls).toFixed(4)}`)
    }
    return Promise.resolve({ lines })
  }

  function audioFilesFor(dir, size = 1000, metaTags = {}, fileName = (i) => `part${i}.mp3`) {
    return [0, 1, 2, 3].map((i) => ({
      index: i + 1,
      ino: `ino-${Path.basename(dir)}-${i}`,
      duration: FILE_SEC,
      exclude: false,
      mimeType: 'audio/mpeg',
      metaTags: { ...metaTags },
      metadata: { filename: fileName(i), ext: '.mp3', path: `${dir.replace(/\\/g, '/')}/${fileName(i)}`, relPath: fileName(i), size }
    }))
  }

  const scannerChapters = () => [0, 1, 2, 3].map((i) => ({ id: i, title: `part${i}`, start: i * FILE_SEC, end: (i + 1) * FILE_SEC }))

  function makeDir(name, fileName = (i) => `part${i}.mp3`) {
    const dir = Path.join(metadataDir, 'books', name)
    fs.mkdirSync(dir, { recursive: true })
    for (let i = 0; i < 4; i++) {
      const f = Path.join(dir, fileName(i))
      fs.writeFileSync(f, 'x'.repeat(1000))
      fs.utimesSync(f, OLD_MTIME, OLD_MTIME)
    }
    return dir
  }

  async function createItem({ title = 'Dungeon Crawler Carl', asin = null, chapters, dir = itemDir, ebook = false, narrators = ['Jeff Hays'], locale = null, subtitle = null, author = 'Matt Dinniman', relPath = null, metaTags = {}, fileName } = {}) {
    const audioFiles = audioFilesFor(dir, 1000, { ...metaTags, ...(locale ? { tagAudibleLocale: locale } : {}) }, fileName)
    const book = await Database.bookModel.create({ title, subtitle, asin, audioFiles, tags: [], narrators, genres: [], chapters: chapters || scannerChapters(), duration: T, ebookFile: ebook ? { ino: 'ebook', metadata: { filename: 'b.epub', path: `${dir}/b.epub` }, ebookFormat: 'epub' } : null })
    const libraryFiles = audioFiles.map((af) => ({ ino: af.ino, fileType: 'audio', isSupplementary: null, metadata: af.metadata }))
    const li = await Database.libraryItemModel.create({ title, libraryFiles, mediaId: book.id, mediaType: 'book', libraryId, libraryFolderId: folderId, path: dir.replace(/\\/g, '/'), relPath: relPath || Path.basename(dir), isFile: false, isMissing: false })
    const authorRow = await Database.authorModel.create({ name: author, libraryId })
    await Database.bookAuthorModel.create({ bookId: book.id, authorId: authorRow.id })
    return li.id
  }

  const getItem = (id) => Database.libraryItemModel.getExpandedById(id)

  async function setLibrarySettings(autoPipeline) {
    const library = await Database.libraryModel.findByPk(libraryId)
    library.settings = { ...library.settings, autoPipeline: { ...library.settings.autoPipeline, ...autoPipeline } }
    library.changed('settings', true)
    await library.save()
    return library
  }

  /** run the worker, jumping the clock over waits, until nothing is left to run */
  async function runAll(maxRounds = 40) {
    for (let round = 0; round < maxRounds; round++) {
      await manager.drain()
      const waiting = [...manager.states.values()].filter((s) => (s.status === 'queued' || s.status === 'waiting' || s.status === 'repairing' || (s.status === 'epub' && s.epub?.result === 'queued')) && s.notBefore > clock)
      if (!waiting.length) return
      clock = Math.min(...waiting.map((s) => s.notBefore))
    }
    throw new Error('runAll: still busy')
  }

  /**
   * Queue items as a scan would. Unless `fresh`, the queue time is moved back past the settle wait (the books were
   * found a while ago), so the tests start at the fingerprint check.
   */
  async function addItems(ids, { fresh = false } = {}) {
    const library = await Database.libraryModel.findByPk(libraryId)
    await manager.onItemsAdded(library, ids)
    if (!fresh) for (const id of ids) if (stateOf(id)) stateOf(id).queuedAt -= 10 * 60 * 1000
  }

  const stateOf = (id) => manager.states.get(id)
  const events = (name) => emitted.filter((e) => e[0] === name).map((e) => e[1])

  class FakeEpubManager extends EventEmitter {
    constructor() {
      super()
      this.isConfigured = true
      this.records = new Map()
      this.busy = 0
      this.n = 0
      this.start = sinon.spy(async (libraryItem, user, opts) => {
        if (this.busy > 0) {
          this.busy--
          throw new ChapterbotEpubManager.EpubJobError(429, 'Chapterbot already has too many EPUB jobs queued, try again later')
        }
        const job = { jobId: `job-${++this.n}`, libraryItemId: libraryItem.id, status: 'queued', origin: opts?.origin, error: null, fileName: null }
        this.records.set(libraryItem.id, job)
        return { ...job }
      })
    }

    getRecord(id) {
      return this.records.get(id) || null
    }

    toJSON(record) {
      return { ...record }
    }

    async end(libraryItemId, status, extra = {}) {
      const job = this.records.get(libraryItemId)
      Object.assign(job, { status, ...extra })
      await Promise.all(this.listeners('ended').map((l) => l({ ...job })))
    }
  }

  async function newManager() {
    const m = new ManagerClass()
    m.now = () => clock
    m.autoRun = false
    m.bookFinder = bookFinder
    m.epubManager = epub
    m.speechClient = speechClient
    m.detect = detect
    await m.init(apiRouter, { root, gate: true })
    return m
  }

  beforeEach(async () => {
    clock = Date.parse('2026-10-28T12:00:00Z')
    detectCalls = 0
    pauses = BOOK_STARTS.slice(1).map((t) => [t - 2, t + 0.5])
    metadataDir = fs.mkdtempSync(Path.join(os.tmpdir(), 'abs-pipeline-'))
    root = Path.join(metadataDir, 'pipeline')
    global.MetadataPath = metadataDir
    global.ServerSettings = { storeMetadataWithItem: false, metadataFileFormat: 'json' }

    Database.sequelize = new Sequelize({ dialect: 'sqlite', storage: ':memory:', logging: false })
    Database.sequelize.uppercaseFirst = (str) => (str ? `${str[0].toUpperCase()}${str.substr(1)}` : '')
    await Database.buildModels()
    sinon.stub(Database, 'serverSettings').value({ scannerPreferMatchedMetadata: false })
    apiRouter = new ApiRouter({ auth: new Auth(), apiCacheManager: new ApiCacheManager() })

    sinon.stub(Logger, 'info')
    sinon.stub(Logger, 'warn')
    sinon.stub(Logger, 'error')
    sinon.stub(Logger, 'debug')
    emitted = []
    sinon.stub(SocketAuthority, 'emitter').callsFake((evt, data) => emitted.push([evt, data]))
    sinon.stub(SocketAuthority, 'libraryItemEmitter').callsFake((evt, li) => emitted.push([evt, { id: li.id }]))

    // quiet hours all day: EPUB steps start at once unless a test sets the window
    const settings = { ...Database.libraryModel.getDefaultLibrarySettingsForMediaType('book'), autoPipeline: { ...defaultAutoPipelineSettings(), mode: 'on', autoEpub: true, sweepStart: '00:00', sweepEnd: '23:59' } }
    // scanned before: the first scan of a library queues nothing
    const library = await Database.libraryModel.create({ name: 'Books', mediaType: 'book', provider: 'audible', settings, lastScan: clock - 24 * 3600 * 1000 })
    const folder = await Database.libraryFolderModel.create({ path: metadataDir, libraryId: library.id })
    libraryId = library.id
    folderId = folder.id
    itemDir = makeDir('dcc')

    bookFinder = {
      results: [candidate()],
      chapters: audibleChapters(),
      /** ASIN lookups: asin -> { region, book } | 'missing' (no region has it) | 'error' (the library region fails); any other ASIN is a US book like candidate() */
      asins: {},
      search: sinon.spy(async () => bookFinder.results.map((r) => ({ ...r }))),
      findChapters: sinon.spy(async () => bookFinder.chapters),
      findAudibleAsin: sinon.spy(async (asin, preferred) => {
        const first = preferred[0] || 'us'
        const entry = bookFinder.asins[asin]
        if (entry === 'missing') return { region: null, book: null, tried: ['us', 'in', 'uk'].map((region) => ({ region, status: 'not-found' })) }
        if (entry === 'error') return { region: null, book: null, tried: [{ region: first, status: 'error' }] }
        if (entry === 'error-elsewhere')
          return {
            region: null,
            book: null,
            tried: [
              { region: first, status: 'not-found' },
              { region: 'de', status: 'error' }
            ]
          }
        const { region, book } = entry || { region: 'us', book: candidate({ asin }) }
        return { region, book: { ...book }, tried: [{ region: first, status: region === first ? 'found' : 'not-found' }, ...(region === first ? [] : [{ region, status: 'found' }])] }
      })
    }
    // what the fake Whisper hears: the chapter title right after each start
    speech = { busyCalls: 0, failCalls: 0, late: new Set(), headingFor: (start) => BOOK_TITLES[BOOK_STARTS.findIndex((s) => Math.abs(s - start) < 0.01)] || 'Something else' }
    speechClient = {
      configured: true,
      isConfigured: () => speechClient.configured,
      mapFiles: (timeline) => timeline.filter((t) => t.duration > 0).map((t) => ({ path: t.path, offset: t.offset, duration: t.duration })),
      verify: sinon.spy(async ({ starts }) => {
        if (speech.busyCalls > 0) {
          speech.busyCalls--
          throw Object.assign(new Error('busy'), { status: 503 })
        }
        return {
          model: 'fake',
          results: starts.map((start) => {
            const title = speech.headingFor(start)
            if (speech.late.has(title)) return { start, before: `and so it ended. ${title}.`, after: 'The rain fell on the dungeon floor for a long time.' }
            return { start, before: 'and so it ended.', after: `${title}. The rain fell on the dungeon floor.` }
          })
        }
      })
    }
    epub = new FakeEpubManager()
    manager = await newManager()
  })

  afterEach(async () => {
    await manager.reset()
    await AutoPipelineManager.reset()
    sinon.restore()
    LibraryScanner.libraryLocks.clear()
    chapterSnapRunner._runningJobs.clear()
    TaskManager.tasks = []
    await Database.sequelize.close()
    fs.rmSync(metadataDir, { recursive: true, force: true })
  })

  describe('new item -> done', () => {
    it('waits for the files, matches, applies snapped and speech-checked Audible chapters and starts the EPUB', async () => {
      const id = await createItem()
      await addItems([id])
      expect(stateOf(id)).to.include({ status: 'queued', step: 'waiting', dryRun: false, trigger: 'scan' })

      // first fingerprint check, then a second one a minute later
      await manager.drain()
      expect(stateOf(id)).to.include({ status: 'waiting', reason: 'checking that the files are complete' })
      expect(bookFinder.search.called).to.equal(false)
      clock += 60 * 1000
      await manager.drain()

      const state = stateOf(id)
      expect(state.match).to.include({ result: 'matched', asin: ASIN, confidence: 100, applied: true })
      expect(state.chapters).to.include({ result: 'applied', count: 5 })
      expect(state).to.include({ status: 'epub' })
      expect(state.epub).to.deep.equal({ result: 'running', jobId: 'job-1' })

      const li = await getItem(id)
      expect(li.media.asin).to.equal(ASIN)
      expect(li.media.chapters.map((c) => [c.title, c.start])).to.deep.equal(BOOK_TITLES.map((t, i) => [t, BOOK_STARTS[i]]))
      expect(state.chapters.appliedHash).to.equal(chapterPlan.chaptersHash(li.media.chapters))
      expect(bookFinder.findChapters.calledOnceWith(ASIN, 'us')).to.equal(true)
      // every chapter after the first was speech checked, in one chunk
      expect(speechClient.verify.callCount).to.equal(1)
      expect(speechClient.verify.firstCall.args[0].starts).to.deep.equal(BOOK_STARTS.slice(1))

      // backup of the scanner chapters
      const backups = await manager.listBackups(id)
      expect(backups).to.have.length(1)
      expect(backups[0]).to.include({ chapters: 4, source: 'audible:aligned', reason: 'auto' })
      // the metadata file has the chapters (they survive rescans)
      const metadata = JSON.parse(fs.readFileSync(Path.join(metadataDir, 'items', id, 'metadata.json'), 'utf8'))
      expect(metadata.asin).to.equal(ASIN)
      expect(metadata.chapters).to.have.length(5)

      // EPUB started by the pipeline (no user)
      expect(epub.start.calledOnce).to.equal(true)
      expect(epub.start.firstCall.args[1]).to.equal(null)
      expect(epub.start.firstCall.args[2]).to.deep.equal({ origin: 'pipeline' })

      await epub.end(id, 'done', { fileName: 'Dungeon Crawler Carl (from audio).epub' })
      expect(stateOf(id)).to.include({ status: 'done' })
      expect(stateOf(id).reason).to.equal(`matched ${ASIN} at 100 %, 5 chapters applied, EPUB "Dungeon Crawler Carl (from audio).epub"`)

      // persisted, tasks shown in the stock task list, sockets for the processing page
      const onDisk = JSON.parse(fs.readFileSync(Path.join(root, id, 'state.json'), 'utf8'))
      expect(onDisk.status).to.equal('done')
      const tasks = events('task_started').map((t) => t.title)
      expect(tasks).to.include('Auto pipeline: matching - Dungeon Crawler Carl')
      expect(tasks).to.include('Auto pipeline: chapters - Dungeon Crawler Carl')
      expect(tasks).to.include('Auto pipeline: epub - Dungeon Crawler Carl')
      expect(events('pipeline_item_updated').map((s) => s.status)).to.include.members(['queued', 'waiting', 'matching', 'chapters', 'epub', 'done'])
      expect(events('item_updated').length).to.be.at.least(2)
      expect(TaskManager.tasks).to.have.length(0)
    })

    it('a debranded Audible chapter list is used when it fits the audio', async () => {
      // Audible runtime includes 2 s intro and 3 s outro the file does not have
      bookFinder.chapters = audibleChapters({ starts: [0, 602, 1502, 2302, 3202], runtimeMs: (T + 5) * 1000, intro: 2000, outro: 3000 })
      const id = await createItem()
      await addItems([id])
      await runAll()
      expect(stateOf(id).chapters.source).to.include({ kind: 'aligned', variant: 'debranded' })
      const li = await getItem(id)
      expect(li.media.chapters.map((c) => c.start)).to.deep.equal(BOOK_STARTS)
    })

    it('a second run over chapters the pipeline applied keeps them without writing anything', async () => {
      const id = await createItem({ asin: ASIN })
      await setLibrarySettings({ autoEpub: false })
      await addItems([id])
      await runAll()
      expect(stateOf(id).chapters.result).to.equal('applied')
      const updates = events('item_updated').length

      await manager.runItem(await getItem(id), await Database.libraryModel.findByPk(libraryId))
      await runAll()
      // recognised as the pipeline's own chapters (not a person's edit), checked again and found right
      expect(stateOf(id).chapters).to.include({ result: 'kept', reason: 'already-correct', current: 'pipeline' })
      expect(stateOf(id).status).to.equal('done')
      expect(await manager.listBackups(id)).to.have.length(1)
      expect(events('item_updated')).to.have.length(updates)
    })

    it('chapters equal to Audible that the pipeline did not make count as edited by a person and are kept', async () => {
      const chapters = BOOK_STARTS.map((s, i) => ({ id: i, title: BOOK_TITLES[i], start: s, end: i + 1 < BOOK_STARTS.length ? BOOK_STARTS[i + 1] : T }))
      const id = await createItem({ asin: ASIN, chapters })
      await setLibrarySettings({ autoEpub: false })
      await addItems([id])
      await runAll()
      expect(stateOf(id).chapters).to.include({ result: 'kept', reason: 'user-edited' })
      expect(events('item_updated')).to.have.length(0)
    })
  })

  describe('waiting', () => {
    it('does nothing while files are still being copied, and restarts the check when they change', async () => {
      const id = await createItem()
      const now = new Date(clock)
      fs.utimesSync(Path.join(itemDir, 'part3.mp3'), now, now)
      await addItems([id])
      await manager.drain()
      expect(stateOf(id)).to.include({ status: 'waiting', reason: 'waiting for the files to settle' })
      expect(stateOf(id).notBefore).to.equal(clock + 5 * 60 * 1000)

      // settled; first check
      clock += 5 * 60 * 1000
      await manager.drain()
      expect(stateOf(id).reason).to.equal('checking that the files are complete')
      // a file grows before the second check: the check starts over (and the new mtime has to settle again)
      fs.appendFileSync(Path.join(itemDir, 'part3.mp3'), 'more')
      const later = new Date(clock - 6 * 60 * 1000)
      fs.utimesSync(Path.join(itemDir, 'part3.mp3'), later, later)
      clock += 60 * 1000
      await manager.drain()
      expect(stateOf(id).reason).to.equal('checking that the files are complete')
      expect(bookFinder.search.called).to.equal(false)
      clock += 60 * 1000
      await manager.drain()
      expect(bookFinder.search.calledOnce).to.equal(true)
    })

    it('waits while the library is being scanned', async () => {
      const id = await createItem()
      LibraryScanner.libraryLocks.set(libraryId, Promise.resolve())
      await addItems([id])
      await manager.drain()
      expect(stateOf(id).reason).to.equal('waiting for the library scan to finish')
      LibraryScanner.libraryLocks.delete(libraryId)
      await runAll()
      expect(stateOf(id).status).to.equal('epub')
    })
  })

  describe('items without audio (Full Library: ebook-only-skipped)', () => {
    /**
     * A book item as the scanner leaves it: `audio` probed audio files (`exclude` per file), `unreadable` audio files
     * in the folder that ffprobe could not read (the scanner keeps them in libraryFiles only), `ebook` an EPUB.
     * Modeled on Another Country / Quidditch Through the Ages (an .epub, cover.jpg and metadata.json, no audio).
     */
    async function createBare({ title = 'Another Country', audio = [], unreadable = 0, ebook = true, isMissing = false } = {}) {
      const dir = Path.join(metadataDir, 'books', title)
      fs.mkdirSync(dir, { recursive: true })
      const p = (f) => `${dir.split(Path.sep).join('/')}/${f}`
      const audioFiles = audio.map((exclude, i) => ({ ...audioFilesFor(dir)[i], exclude }))
      const files = [...audioFiles.map((af) => af.metadata.filename), ...[...Array(unreadable)].map((_, i) => `broken${i}.mp3`), ...(ebook ? [`${title}.epub`] : []), 'cover.jpg', 'metadata.json']
      const libraryFiles = files.map((f, i) => ({ ino: `ino-${title}-${i}`, isSupplementary: null, metadata: { filename: f, ext: Path.extname(f), path: p(f), relPath: f, size: 10 } }))
      const book = await Database.bookModel.create({
        title,
        audioFiles,
        tags: [],
        narrators: [],
        genres: [],
        chapters: [],
        duration: audioFiles.length * FILE_SEC,
        ebookFile: ebook ? { ino: 'ebook', metadata: { filename: `${title}.epub`, ext: '.epub', path: p(`${title}.epub`) }, ebookFormat: 'epub' } : null
      })
      const li = await Database.libraryItemModel.create({ title, libraryFiles, mediaId: book.id, mediaType: 'book', libraryId, libraryFolderId: folderId, path: p('').slice(0, -1), relPath: title, isFile: false, isMissing })
      return li.id
    }

    const runOne = async (id) => {
      await manager.runItem(await getItem(id), await Database.libraryModel.findByPk(libraryId), { fix: true, userId: 'user-1' })
      await runAll()
      return stateOf(id)
    }

    it('an ebook-only book run by hand is skipped as not applicable, with the reason', async () => {
      const id = await createBare()
      const state = await runOne(id)
      expect(state).to.include({ status: 'skipped', skip: 'ebook-only', reason: 'ebook only, no audio: matching and chapters do not apply' })
      expect(bookFinder.search.called).to.equal(false)
      expect(manager.getState(id).skip).to.equal('ebook-only')
    })

    it('library runs and scans do not queue an ebook-only book, but do queue the audiobook next to it', async () => {
      const ebookId = await createBare()
      const bookId = await createItem()
      const library = await Database.libraryModel.findByPk(libraryId)
      expect(await manager.runLibrary(library, 'all')).to.deep.equal({ queued: 1 })
      expect(stateOf(ebookId)).to.equal(undefined)
      expect(stateOf(bookId)).to.include({ status: 'queued' })
      await manager.dismiss(bookId)
      await addItems([ebookId, bookId])
      expect(stateOf(ebookId)).to.equal(undefined)
      expect(stateOf(bookId)).to.include({ status: 'queued', trigger: 'scan' })
    })

    it('audio files the scanner could not read are a failure that says so, not a skip (even with an ebook)', async () => {
      const id = await createBare({ title: 'Broken Audio', unreadable: 3 })
      expect(await manager.runLibrary(await Database.libraryModel.findByPk(libraryId), 'all')).to.deep.equal({ queued: 1 })
      await runAll()
      expect(stateOf(id)).to.include({ status: 'failed', skip: 'audio-unreadable', reason: 'no playable audio: 3 audio files in the folder could not be read (corrupt or unsupported)' })
    })

    it('an item with no audio and no ebook fails with that reason', async () => {
      const id = await createBare({ title: 'Empty', ebook: false })
      expect(await runOne(id)).to.include({ status: 'failed', skip: 'no-media', reason: 'no audio files and no ebook in the item folder' })
    })

    it('a book whose audio is all excluded is skipped with that reason (still queued: it has audio)', async () => {
      const id = await createBare({ title: 'Excluded', audio: [true, true] })
      expect(await manager.runLibrary(await Database.libraryModel.findByPk(libraryId), 'all')).to.deep.equal({ queued: 1 })
      await runAll()
      expect(stateOf(id)).to.include({ status: 'skipped', skip: 'audio-excluded', reason: 'every audio file is excluded from playback (2 files)' })
    })

    it('a book whose files are missing on disk fails with that reason when run by hand', async () => {
      const id = await createBare({ title: 'Gone', isMissing: true })
      expect(await runOne(id)).to.include({ status: 'failed', skip: 'missing', reason: "the item's files are missing on disk" })
    })

    it('a book with one included audio file among excluded ones is processed normally', async () => {
      const id = await createBare({ title: 'Partly Excluded', audio: [true, false] })
      const state = await runOne(id)
      expect(state.skip).to.equal(undefined)
      expect(state.status).to.not.equal('skipped')
      expect(bookFinder.search.called).to.equal(true)
    })
  })

  describe('gates', () => {
    it('ignores new items when the library mode is off, the server gate is off or the library holds podcasts', async () => {
      const id = await createItem()
      await setLibrarySettings({ mode: 'off' })
      await addItems([id])
      expect(manager.states.size).to.equal(0)

      await setLibrarySettings({ mode: 'on' })
      manager.gate = false
      await addItems([id])
      expect(manager.states.size).to.equal(0)
      manager.gate = true

      await manager.onItemsAdded({ id: libraryId, mediaType: 'podcast', settings: { autoPipeline: { mode: 'on' } } }, [id])
      expect(manager.states.size).to.equal(0)
    })

    it('a manual run works while the mode is off', async () => {
      const id = await createItem()
      const library = await setLibrarySettings({ mode: 'off', autoEpub: false })
      const state = await manager.runItem(await getItem(id), library)
      expect(state).to.include({ trigger: 'manual', manual: true, dryRun: false })
      await runAll()
      // manual runs do not wait for the files to settle
      expect(stateOf(id)).to.include({ status: 'done' })
      expect(stateOf(id).chapters.result).to.equal('applied')
    })
  })

  describe('matching', () => {
    it('low confidence stops for review and changes nothing', async () => {
      bookFinder.results = [candidate({ author: 'Somebody Else', asin: 'B0WRONG001' }), candidate({ title: 'Another Book', asin: 'B0WRONG002' })]
      const id = await createItem()
      await addItems([id])
      await runAll()
      const state = stateOf(id)
      expect(state).to.include({ status: 'needs-review', reason: 'match: low-confidence' })
      expect(state.match.candidates).to.have.length(2)
      expect(state.match.confidence).to.be.below(95)
      expect(bookFinder.findChapters.called).to.equal(false)
      expect(epub.start.called).to.equal(false)
      const li = await getItem(id)
      expect(li.media.asin).to.equal(null)
      expect(li.media.chapters).to.have.length(4)
    })

    it('two editions close together stop as ambiguous', async () => {
      bookFinder.results = [candidate({ asin: 'B0EDITION1' }), candidate({ asin: 'B0EDITION2', narrator: 'Jeff Hays' })]
      const id = await createItem({ narrators: [] })
      await addItems([id])
      await runAll()
      expect(stateOf(id)).to.include({ status: 'needs-review', reason: 'match: ambiguous' })
    })

    it('a close translation of the best result makes no ambiguity for an untagged book (Demon Copperhead: the German edition 97 %)', async () => {
      // the item has no language tag and no narrator: the US store's language (English) tells the two apart
      bookFinder.results = [candidate({ asin: 'B0ENGLISH1', narrator: 'Charlie Thurston', language: 'English' }), candidate({ asin: 'B0GERMAN01', title: 'Dungeon Crawler Carl (German edition)', narrator: 'Fabian Busch', duration: (T / 60) * 0.981, language: 'German' })]
      const id = await createItem({ narrators: [] })
      await addItems([id])
      await runAll()
      const state = stateOf(id)
      expect(state.match).to.include({ result: 'matched', asin: 'B0ENGLISH1', path: 'title-search' })
      expect(state.match.candidates.map((c) => c.asin)).to.include('B0GERMAN01')
      expect(state.match.candidates.find((c) => c.asin === 'B0GERMAN01')).to.include({ language: 'german' })
      expect((await getItem(id)).media.asin).to.equal('B0ENGLISH1')
    })

    it('a translation that fits the audio better than the store language edition still stops as ambiguous', async () => {
      // the audio may be the German reading: the English edition, about as close to its runtime, comes within 3 points
      bookFinder.results = [candidate({ asin: 'B0GERMAN01', narrator: 'Fabian Busch', language: 'German' }), candidate({ asin: 'B0ENGLISH1', narrator: 'Charlie Thurston', duration: (T / 60) * 1.019, language: 'English' })]
      const id = await createItem({ narrators: [] })
      await addItems([id])
      await runAll()
      expect(stateOf(id)).to.include({ status: 'needs-review', reason: 'match: ambiguous' })
      expect((await getItem(id)).media.asin).to.equal(null)
    })

    it('never matches an item that already has an ASIN of its library region, and uses that ASIN for the chapters', async () => {
      const id = await createItem({ asin: 'B0MANUAL01' })
      await addItems([id])
      await runAll()
      expect(bookFinder.search.called).to.equal(false)
      expect(bookFinder.findAudibleAsin.firstCall.args).to.deep.equal(['B0MANUAL01', ['us']])
      expect(stateOf(id).match).to.include({ result: 'existing-asin', asin: 'B0MANUAL01', path: 'asin-region', region: 'us', confidence: 100 })
      expect(bookFinder.findChapters.calledOnceWith('B0MANUAL01', 'us')).to.equal(true)
      expect((await getItem(id)).media.asin).to.equal('B0MANUAL01')
      expect(events('item_updated').length).to.equal(1) // the chapters only
    })

    it('an ASIN from another Audible store is looked up there (file locale first), applied, and that region gives the chapters', async () => {
      const blurb = 'The spellbinding sequel to The Knight and the Moth from multi-million-copy bestseller Matt Dinniman'
      bookFinder.asins = { B0INDIA001: { region: 'in', book: candidate({ asin: 'B0INDIA001', subtitle: blurb, publisher: 'Indian Publisher' }) } }
      const id = await createItem({ asin: 'B0INDIA001', locale: 'india', subtitle: blurb })
      await setLibrarySettings({ autoEpub: false })
      await addItems([id])
      await runAll()
      const state = stateOf(id)
      expect(bookFinder.findAudibleAsin.firstCall.args).to.deep.equal(['B0INDIA001', ['us', 'in']])
      expect(bookFinder.search.called).to.equal(false)
      expect(state.match).to.include({ result: 'matched', asin: 'B0INDIA001', path: 'asin-other-region', region: 'in', applied: true, clearedSubtitle: blurb })
      expect(state.match.confidence).to.be.at.least(95)
      expect(state.match.paths).to.deep.equal([{ path: 'asin-other-region', region: 'in', result: 'matched', confidence: state.match.confidence }])
      expect(bookFinder.findChapters.calledOnceWith('B0INDIA001', 'in')).to.equal(true)
      expect(state.chapters).to.include({ result: 'applied' })
      expect(state.chapters.source).to.include({ asin: 'B0INDIA001', region: 'in', kind: 'aligned' })
      const li = await getItem(id)
      expect(li.media.asin).to.equal('B0INDIA001')
      expect(li.media.publisher).to.equal('Indian Publisher')
      // the blurb from the tags is gone, and the match's blurb was not written
      expect(li.media.subtitle).to.equal(null)
    })

    it('a bogus ASIN (no Audible region has it) falls back to a title search, whose match replaces it', async () => {
      bookFinder.asins = { B0BOGUS001: 'missing' }
      const id = await createItem({ asin: 'B0BOGUS001', title: 'Dungeon Crawler Carl (Unabridged)' })
      await setLibrarySettings({ autoEpub: false })
      await addItems([id])
      await runAll()
      const state = stateOf(id)
      expect(bookFinder.search.firstCall.args.slice(1, 4)).to.deep.equal(['audible', 'Dungeon Crawler Carl', 'Matt Dinniman'])
      expect(state.match).to.include({ result: 'matched', asin: ASIN, path: 'title-search', region: 'us', applied: true, replacedAsin: 'B0BOGUS001', existingAsin: 'B0BOGUS001' })
      expect(state.match.asinCheck).to.deep.equal({ asin: 'B0BOGUS001', result: 'not-found' })
      expect(state.match.paths.map((p) => p.path)).to.deep.equal(['asin', 'title-search'])
      expect((await getItem(id)).media.asin).to.equal(ASIN)
      expect(bookFinder.findChapters.calledOnceWith(ASIN, 'us')).to.equal(true)
      expect(state.chapters.result).to.equal('applied')
    })

    it('an ASIN of another book is replaced by a confident title match', async () => {
      bookFinder.asins = { B0OTHER001: { region: 'us', book: candidate({ asin: 'B0OTHER001', title: 'A Totally Different Story', author: 'Somebody Else' }) } }
      const id = await createItem({ asin: 'B0OTHER001' })
      await setLibrarySettings({ autoEpub: false })
      await addItems([id])
      await runAll()
      const state = stateOf(id)
      expect(state.match).to.include({ result: 'matched', asin: ASIN, path: 'title-search', replacedAsin: 'B0OTHER001' })
      expect(state.match.asinCheck).to.include({ asin: 'B0OTHER001', result: 'other-book', region: 'us' })
      expect((await getItem(id)).media.asin).to.equal(ASIN)
    })

    it('an ASIN that cannot be checked (Audible lookup fails) is kept as before', async () => {
      bookFinder.asins = { B0MANUAL01: 'error' }
      const id = await createItem({ asin: 'B0MANUAL01' })
      await addItems([id])
      await runAll()
      expect(bookFinder.search.called).to.equal(false)
      expect(stateOf(id).match).to.include({ result: 'existing-asin', asin: 'B0MANUAL01', path: 'asin-unverified' })
      expect((await getItem(id)).media.asin).to.equal('B0MANUAL01')
    })

    it('an ASIN missing from the library region while another region fails is retried, not replaced', async () => {
      bookFinder.asins = { B0MANUAL01: 'error-elsewhere' }
      const id = await createItem({ asin: 'B0MANUAL01' })
      await addItems([id])
      await manager.drain()
      clock += 60 * 1000
      await manager.drain()
      expect(stateOf(id)).to.include({ status: 'queued', step: 'matching', attempts: 1 })
      expect(stateOf(id).reason).to.match(/^retrying after an error: the ASIN B0MANUAL01 lookup failed in region\(s\) de/)
      expect(bookFinder.search.called).to.equal(false)
      expect((await getItem(id)).media.asin).to.equal('B0MANUAL01')
    })

    it('an other-store edition below the threshold: the library-region title match is applied, and the chapters come from the edition whose runtime fits the file', async () => {
      // the file's own edition (India) under another author spelling: scored 60, not plainly another book
      bookFinder.asins = { B0INDIA001: { region: 'in', book: candidate({ asin: 'B0INDIA001', author: 'Somebody Else' }) } }
      const usEdition = audibleChapters({ starts: [0, 640, 1540, 2340, 3240], runtimeMs: (T + 160) * 1000 })
      bookFinder.findChapters = sinon.spy(async (asin, region) => (asin === 'B0INDIA001' && region === 'in' ? audibleChapters() : usEdition))
      const id = await createItem({ asin: 'B0INDIA001', locale: 'india' })
      await setLibrarySettings({ autoEpub: false })
      await addItems([id])
      await runAll()
      const state = stateOf(id)
      expect(state.match).to.include({ result: 'matched', asin: ASIN, path: 'title-search', region: 'us', replacedAsin: 'B0INDIA001' })
      expect(state.match.fileEdition).to.deep.equal({ asin: 'B0INDIA001', region: 'in' })
      expect(bookFinder.findChapters.args).to.deep.equal([
        [ASIN, 'us'],
        ['B0INDIA001', 'in']
      ])
      expect(state.chapters.source).to.include({ asin: 'B0INDIA001', region: 'in', kind: 'aligned' })
      expect(state.chapters.result).to.equal('applied')
      expect((await getItem(id)).media.chapters.map((c) => c.start)).to.deep.equal(BOOK_STARTS)
    })

    it('without an ASIN, a book only the file region knows is found by a title search there', async () => {
      bookFinder.search = sinon.spy(async (li, provider) => (provider === 'audible.uk' ? [candidate({ asin: 'B0UKONLY01' })] : []))
      const id = await createItem({ locale: 'uk' })
      await setLibrarySettings({ autoEpub: false })
      await addItems([id])
      await runAll()
      const state = stateOf(id)
      expect(bookFinder.search.args.map((a) => a[1])).to.include.members(['audible', 'audible.uk'])
      expect(state.match).to.include({ result: 'matched', asin: 'B0UKONLY01', path: 'title-search-file-region', region: 'uk' })
      expect(bookFinder.findChapters.calledOnceWith('B0UKONLY01', 'uk')).to.equal(true)
    })

    describe('the book with another runtime (Full Library: match-duration-mismatch)', () => {
      // the first title search of each store (widerSearch's further searches ask no fuzzy searches)
      const providers = () => bookFinder.search.args.filter((a) => a[6]?.maxFuzzySearches !== 0).map((a) => a[1])
      // the further searches of widerSearch: only ever in the library's store
      const widerProviders = () => [...new Set(bookFinder.search.args.filter((a) => a[6]?.maxFuzzySearches === 0).map((a) => a[1]))]

      it("a catalogue runtime that is not the audio's: the edition's chapter runtime decides (Invisible Women 720 min, its chapters 564.8)", async () => {
        bookFinder.results = [candidate({ duration: (T / 60) * 1.27, language: 'English' })]
        await setLibrarySettings({ autoEpub: false })
        const id = await createItem()
        await addItems([id])
        await runAll()
        const state = stateOf(id)
        expect(state.match).to.include({ result: 'matched', asin: ASIN, path: 'title-search', region: 'us' })
        expect(state.match.confidence).to.be.at.least(95)
        expect(state.match.candidates[0]).to.include({ durationMin: 66.67, catalogDurationMin: (T / 60) * 1.27 })
        // the US search decided: no other store is asked
        expect(providers()).to.deep.equal(['audible'])
        expect(state.chapters).to.include({ result: 'applied' })
      })

      it('a match the catalogue runtimes make is never re-scored: no chapter request in the match step', async () => {
        bookFinder.results = [candidate({ duration: T / 60 + 1 })]
        await setLibrarySettings({ autoEpub: false, autoChapters: false })
        const id = await createItem()
        await addItems([id])
        await runAll()
        expect(stateOf(id).match).to.include({ result: 'matched', asin: ASIN })
        expect(bookFinder.findChapters.called).to.equal(false)
      })

      it("another edition in the library's store, the audio's in another English store (Leviathan Wakes: US 2017 re-release, UK 2015 edition)", async () => {
        const US = 'B0USLONG01'
        const UK = 'B0UKFITS01'
        bookFinder.search = sinon.spy(async (li, provider) => {
          if (provider === 'audible') return [candidate({ asin: US, duration: (T / 60) * 1.09, language: 'English' })]
          if (provider === 'audible.uk') return [candidate({ asin: UK, language: 'English' })]
          return []
        })
        bookFinder.findChapters = sinon.spy(async (asin) => (asin === US ? audibleChapters({ runtimeMs: T * 1090 }) : audibleChapters()))
        await setLibrarySettings({ autoEpub: false })
        const id = await createItem()
        await addItems([id])
        await runAll()
        const state = stateOf(id)
        expect(state.match).to.include({ result: 'matched', asin: UK, path: 'title-search-other-store', region: 'uk', applied: true })
        expect(state.match.paths.map((p) => [p.path, p.region, p.result])).to.deep.equal([
          ['title-search', 'us', 'needs-review'],
          ['title-search-other-store', 'uk', 'matched']
        ])
        // stops at the first store that has it
        expect(providers()).to.deep.equal(['audible', 'audible.uk'])
        expect((await getItem(id)).media.asin).to.equal(UK)
        // the chapters are that store's edition's
        expect(bookFinder.findChapters.lastCall.args).to.deep.equal([UK, 'uk'])
        expect(state.chapters).to.include({ result: 'applied' })
        expect(state.chapters.source).to.include({ asin: UK, region: 'uk', kind: 'aligned' })
      })

      it('no store sells an edition that fits: review as other-edition with the closest edition, nothing written (Pretty Girls)', async () => {
        bookFinder.results = [candidate({ duration: (T / 60) * 1.1, language: 'English' })]
        bookFinder.chapters = audibleChapters({ runtimeMs: T * 1100 })
        const id = await createItem()
        await addItems([id])
        await runAll()
        const state = stateOf(id)
        expect(state).to.include({ status: 'needs-review', reason: 'match: other-edition' })
        expect(state.match).to.include({ result: 'needs-review', reason: 'other-edition', asin: ASIN })
        expect(state.match.edition).to.deep.equal({ asin: ASIN, title: 'Dungeon Crawler Carl', narrator: 'Jeff Hays', runtimeMin: 73.33, audioMin: 66.7, diffPct: 10, sameNarrator: 'same', region: 'us' })
        expect(providers()).to.deep.equal(['audible', 'audible.uk', 'audible.ca', 'audible.au', 'audible.in'])
        expect(widerProviders()).to.deep.equal(['audible'])
        expect((await getItem(id)).media.asin).to.equal(null)
        expect(events('item_updated')).to.have.length(0)
      })

      it('another book or a translation: no other store is searched and the review stays low-confidence', async () => {
        for (const [name, result] of [
          ['other-book', candidate({ title: 'Another Book Entirely', duration: (T / 60) * 1.1, language: 'English' })],
          ['translation', candidate({ title: 'Dungeon Crawler Carl - Die Apokalypse', duration: (T / 60) * 1.1, language: 'German' })]
        ]) {
          bookFinder.search.resetHistory()
          bookFinder.findChapters.resetHistory()
          bookFinder.results = [result]
          const id = await createItem({ dir: makeDir(name) })
          await addItems([id])
          await runAll()
          expect(stateOf(id), name).to.include({ status: 'needs-review', reason: 'match: low-confidence' })
          expect(stateOf(id).match.edition, name).to.equal(undefined)
          expect(providers(), name).to.deep.equal(['audible'])
          expect(bookFinder.findChapters.called, name).to.equal(false)
        }
      })

      it('audio far shorter than every edition (Nemesis Games 471 of 1087 min): the stores are searched, the review stays low-confidence', async () => {
        bookFinder.results = [candidate({ duration: (T / 60) * 2.3, language: 'English' })]
        bookFinder.chapters = audibleChapters({ runtimeMs: T * 2300 })
        const id = await createItem()
        await addItems([id])
        await runAll()
        expect(stateOf(id)).to.include({ status: 'needs-review', reason: 'match: low-confidence' })
        expect(stateOf(id).match.edition).to.equal(undefined)
        expect(providers()).to.have.length(5)
        expect(widerProviders()).to.deep.equal(['audible'])
        // the files are part0 to part3, every part there: nothing says the audio is incomplete
        expect(stateOf(id).match.incomplete).to.equal(undefined)
      })

      describe('audio-incomplete (Full Library: Nemesis Games holds only "Part 2 - 001" to "- 027", 471 of 1086 min)', () => {
        const part2 = (i) => `Dungeon Crawler Carl (Unabridged) Part 2 - 00${i + 1}.mp3`

        it('the files are part 2 and the English edition runs 2.3 times longer: review as audio-incomplete, nothing written', async () => {
          bookFinder.results = [
            candidate({ asin: 'B0ITALIAN1', title: 'Dungeon Crawler Carl - Il dungeon', duration: (T / 60) * 2.28, language: 'Italian' }),
            candidate({ duration: (T / 60) * 2.3, language: 'English' })
          ]
          bookFinder.chapters = audibleChapters({ runtimeMs: T * 2300 })
          const id = await createItem({ dir: makeDir('nemesis', part2), fileName: part2 })
          await addItems([id])
          await runAll()
          const state = stateOf(id)
          expect(state).to.include({ status: 'needs-review', reason: 'match: audio incomplete (67 of 153 min, part 1 missing)' })
          expect(state.match).to.include({ result: 'needs-review', reason: 'audio-incomplete' })
          // the English edition, never the translation
          expect(state.match.incomplete).to.deep.equal({ asin: ASIN, title: 'Dungeon Crawler Carl', narrator: 'Jeff Hays', runtimeMin: 153.3, audioMin: 66.7, missingMin: 86.7, parts: { kind: 'part', present: [2], missing: [1], total: null, source: 'filename' }, region: 'us' })
          expect(state.match.edition).to.equal(undefined)
          expect((await getItem(id)).media.asin).to.equal(null)
          expect(events('item_updated')).to.have.length(0)
          const li = await getItem(id)
          const health = getItemHealth({ libraryItem: li, pipelineState: state, scannerChapters: scannerChapters(), processing: false, autoFix: null })
          expect(health.issues).to.deep.equal(['audio-incomplete', 'chapters-unverified'])
          expect(health.next).to.equal(null)
        })

        it('negatives: an edition within the cap (other-edition), another book, or a translation only: never audio-incomplete', async () => {
          for (const [name, results, factor, reason] of [
            ['close', [candidate({ duration: (T / 60) * 1.1, language: 'English' })], 1.1, 'other-edition'],
            ['other-book', [candidate({ title: 'Another Book Entirely', duration: (T / 60) * 2.3, language: 'English' })], 2.3, 'low-confidence'],
            ['translation', [candidate({ title: 'Dungeon Crawler Carl - Il dungeon', duration: (T / 60) * 2.3, language: 'Italian' })], 2.3, 'low-confidence']
          ]) {
            bookFinder.results = results
            bookFinder.chapters = audibleChapters({ runtimeMs: T * 1000 * factor })
            const id = await createItem({ dir: makeDir(`neg-${name}`, part2), fileName: part2 })
            await addItems([id])
            await runAll()
            expect(stateOf(id), name).to.include({ status: 'needs-review', reason: `match: ${reason}` })
            expect(stateOf(id).match.incomplete, name).to.equal(undefined)
          }
        })
      })
    })

    it('a bogus ASIN and no confident title match: review with the candidates, nothing written', async () => {
      bookFinder.asins = { B0BOGUS001: 'missing' }
      bookFinder.results = [candidate({ title: 'Another Book', asin: 'B0WRONG002' })]
      const id = await createItem({ asin: 'B0BOGUS001' })
      await addItems([id])
      await runAll()
      const state = stateOf(id)
      expect(state).to.include({ status: 'needs-review', reason: 'match: low-confidence' })
      expect(state.match).to.include({ result: 'needs-review', path: 'title-search', existingAsin: 'B0BOGUS001' })
      expect(state.match.candidates.map((c) => c.asin)).to.deep.equal(['B0WRONG002'])
      expect(state.match.candidates[0]).to.include({ path: 'title-search', region: 'us' })
      expect((await getItem(id)).media.asin).to.equal('B0BOGUS001')
      expect(bookFinder.findChapters.called).to.equal(false)
      expect(events('item_updated')).to.have.length(0)
    })

    it('a confident first title search runs no further searches', async () => {
      bookFinder.searchAudibleKeywords = sinon.spy(async () => [])
      const id = await createItem()
      await setLibrarySettings({ autoEpub: false })
      await addItems([id])
      await runAll()
      expect(stateOf(id).match).to.include({ result: 'matched', asin: ASIN })
      expect(bookFinder.search.callCount).to.equal(1)
      expect(bookFinder.searchAudibleKeywords.called).to.equal(false)
    })

    it('noisy tags (a series code in the title, the narrator as author): further searches with the tidied title and the folder author find the book', async () => {
      // like "HP07: Harry Potter And The Deathly Hallows" by "Stephen Fry" in J. K. Rowling/...: Audible finds nothing for the tags
      bookFinder.search = sinon.spy(async (li, provider, title, author) => (title === 'Dungeon Crawler Carl' && author === 'Matt Dinniman' ? [candidate()] : []))
      const id = await createItem({ title: 'DCC01: Dungeon Crawler Carl', author: 'Jeff Hays', relPath: 'Matt Dinniman/Dungeon Crawler Carl/DCC01 - Dungeon Crawler Carl/dcc' })
      await setLibrarySettings({ autoEpub: false })
      await addItems([id])
      await runAll()
      const state = stateOf(id)
      expect(bookFinder.search.firstCall.args.slice(2, 4)).to.deep.equal(['DCC01: Dungeon Crawler Carl', 'Jeff Hays'])
      expect(state.match).to.include({ result: 'matched', asin: ASIN, path: 'title-search', applied: true })
      expect(state.match.confidence).to.be.at.least(95)
      expect(state.match.paths[0].searches).to.be.at.least(1)
      expect((await getItem(id)).media.asin).to.equal(ASIN)
      expect(bookFinder.findChapters.calledOnceWith(ASIN, 'us')).to.equal(true)
    })

    it('a misspelled title no title search finds is found by a keyword search', async () => {
      bookFinder.search = sinon.spy(async () => [])
      bookFinder.searchAudibleKeywords = sinon.spy(async (li, provider, keywords) => (keywords === 'Dungeon Crawlr Carl Matt Dinniman' ? [candidate()] : []))
      const id = await createItem({ title: 'Dungeon Crawlr Carl' })
      await setLibrarySettings({ autoEpub: false })
      await addItems([id])
      await runAll()
      expect(bookFinder.searchAudibleKeywords.firstCall.args.slice(1)).to.deep.equal(['audible', 'Dungeon Crawlr Carl Matt Dinniman'])
      expect(stateOf(id).match).to.include({ result: 'matched', asin: ASIN })
    })

    it('further searches that find only other books leave the book for review and write nothing', async () => {
      bookFinder.search = sinon.spy(async (li, provider, title, author) => (author === 'Matt Dinniman' && title !== 'DCC01: Dungeon Crawler Carl' ? [candidate({ title: 'Another Book', asin: 'B0WRONG002' })] : []))
      bookFinder.searchAudibleKeywords = sinon.spy(async () => [])
      const id = await createItem({ title: 'DCC01: Dungeon Crawler Carl', author: 'Jeff Hays', relPath: 'Matt Dinniman/dcc' })
      await addItems([id])
      await runAll()
      const state = stateOf(id)
      expect(state).to.include({ status: 'needs-review', reason: 'match: low-confidence' })
      expect(state.match.candidates.map((c) => c.asin)).to.deep.equal(['B0WRONG002'])
      // results were found, so no keyword search
      expect(bookFinder.searchAudibleKeywords.called).to.equal(false)
      expect(bookFinder.search.callCount).to.be.at.most(1 + 1 + 8)
      expect((await getItem(id)).media.asin).to.equal(null)
      expect(events('item_updated')).to.have.length(0)
    })

    it('a dry run records which path would match and writes nothing', async () => {
      bookFinder.asins = { B0INDIA001: { region: 'in', book: candidate({ asin: 'B0INDIA001' }) } }
      bookFinder.findChapters = sinon.spy(async () => audibleChapters())
      await setLibrarySettings({ mode: 'dryRun', autoEpub: false })
      const id = await createItem({ asin: 'B0INDIA001', locale: 'india' })
      await addItems([id])
      await runAll()
      expect(stateOf(id).match.would).to.match(/^would match B0INDIA001 \(asin-other-region, region in\) at \d+ %$/)
      expect(bookFinder.findChapters.calledOnceWith('B0INDIA001', 'in')).to.equal(true)
      expect(events('item_updated')).to.have.length(0)
    })

    it('does not overwrite an ASIN set while the search ran', async () => {
      const id = await createItem()
      bookFinder.search = sinon.spy(async () => {
        const li = await getItem(id)
        li.media.asin = 'B0SETMEANW'
        await li.media.save()
        return [candidate()]
      })
      await addItems([id])
      await runAll()
      expect(stateOf(id).match).to.include({ result: 'existing-asin', asin: 'B0SETMEANW' })
      expect((await getItem(id)).media.asin).to.equal('B0SETMEANW')
    })

    it('a provider that is not Audible skips matching and chapters', async () => {
      const library = await Database.libraryModel.findByPk(libraryId)
      library.provider = 'google'
      await library.save()
      const id = await createItem()
      await addItems([id])
      await runAll()
      expect(stateOf(id).match).to.include({ result: 'skipped', reason: 'provider' })
      expect(stateOf(id).chapters).to.include({ result: 'skipped', reason: 'provider' })
      expect(stateOf(id).status).to.equal('done')
      expect(epub.start.called).to.equal(false)
      // autoMatchProvider overrides the library provider
      await setLibrarySettings({ autoMatchProvider: 'audible.uk' })
      await manager.runItem(await getItem(id), await Database.libraryModel.findByPk(libraryId))
      await runAll()
      expect(bookFinder.search.firstCall.args[1]).to.equal('audible.uk')
      expect(bookFinder.findChapters.firstCall.args).to.deep.equal([ASIN, 'uk'])
    })
  })

  describe('chapters', () => {
    it('never touches chapters a person edited', async () => {
      const edited = scannerChapters().map((c, i) => ({ ...c, title: `My title ${i}` }))
      const id = await createItem({ asin: ASIN, chapters: edited })
      await addItems([id])
      await runAll()
      expect(stateOf(id).chapters).to.include({ result: 'kept', reason: 'user-edited' })
      expect(detectCalls).to.equal(0)
      // the EPUB still runs (the chapters are kept)
      expect(epub.start.calledOnce).to.equal(true)
      expect((await getItem(id)).media.chapters.map((c) => c.title)).to.deep.equal(edited.map((c) => c.title))
    })

    it('force analyses edited chapters but only through review', async () => {
      const edited = scannerChapters().map((c, i) => ({ ...c, title: `My title ${i}` }))
      const id = await createItem({ asin: ASIN, chapters: edited })
      const library = await Database.libraryModel.findByPk(libraryId)
      await manager.runItem(await getItem(id), library, { force: true })
      await runAll()
      expect(stateOf(id)).to.include({ status: 'needs-review' })
      expect(stateOf(id).chapters.blockers).to.include('user-edited')
      expect((await getItem(id)).media.chapters.map((c) => c.title)).to.deep.equal(edited.map((c) => c.title))
    })

    it('clearly bad edited chapters are proposed for review, never applied', async () => {
      const id = await createItem({ asin: ASIN, chapters: [{ id: 0, title: 'Whole book', start: 0, end: T }] })
      await addItems([id])
      await runAll()
      expect(stateOf(id).status).to.equal('needs-review')
      expect(stateOf(id).chapters.blockers).to.include.members(['user-edited', 'current-one-chapter'])
      expect((await getItem(id)).media.chapters).to.have.length(1)
    })

    it('LATE starts go to review with the full proposal; approve applies it, backs up and continues to the EPUB', async () => {
      speech.late.add('Chapter 2')
      const id = await createItem()
      await addItems([id])
      await runAll()
      const state = stateOf(id)
      expect(state).to.include({ status: 'needs-review' })
      expect(state.reason).to.match(/^chapters: 4 applied, 1 need review \(.*1 LATE/)
      expect(epub.start.called).to.equal(false)
      // the matched ASIN stays; the chapters that passed are applied, the LATE one keeps its Audible start
      const li = await getItem(id)
      expect(li.media.asin).to.equal(ASIN)
      expect(li.media.chapters.map((c) => [c.title, c.start])).to.deep.equal(BOOK_TITLES.map((t, i) => [t, BOOK_STARTS[i]]))

      const proposal = await manager.getProposal(id)
      expect(proposal.source).to.include({ kind: 'aligned', asin: ASIN })
      expect(proposal.failing).to.deep.equal([{ index: 2, why: ['confidence-low', 'late', 'heading-not-heard'] }])
      expect(proposal.snap.chapters[2].speech).to.include({ late: true })
      expect(proposal.snap.chapters[1].speech).to.include({ heading: true })
      expect(proposal.proposedChapters).to.have.length(5)

      // edited chapters from the review UI
      const edited = proposal.proposedChapters.map((c) => ({ ...c }))
      edited[2].start = 1490
      edited[1].end = 1490
      const approved = await manager.approve(id, edited)
      expect(approved.chapters).to.include({ result: 'approved', edited: true, count: 5 })
      expect(approved).to.include({ status: 'epub' })
      expect((await getItem(id)).media.chapters[2].start).to.equal(1490)
      expect(await manager.getProposal(id)).to.equal(null)
      expect(await manager.listBackups(id)).to.have.length(2)
      await runAll()
      expect(epub.start.calledOnce).to.equal(true)

      // chapters edited in the review count as a person's: a later run keeps them
      expect(stateOf(id).chapters.appliedHash).to.equal(null)
      await epub.end(id, 'done', { fileName: 'x.epub' })
      speech.late.clear()
      await manager.runItem(await getItem(id), await Database.libraryModel.findByPk(libraryId), { steps: ['chapters'] })
      await runAll()
      expect(stateOf(id).chapters).to.include({ result: 'kept', reason: 'user-edited' })
      expect((await getItem(id)).media.chapters[2].start).to.equal(1490)
    })

    it('reject keeps the chapters; with continue the EPUB step still runs', async () => {
      speech.late.add('Chapter 2')
      const id = await createItem()
      await addItems([id])
      await runAll()
      const rejected = await manager.reject(id, { continue: true })
      expect(rejected.chapters.result).to.equal('rejected')
      await runAll()
      expect(epub.start.calledOnce).to.equal(true)
      // the chapters applied before the review stay
      expect((await getItem(id)).media.chapters).to.have.length(5)

      const id2 = await createItem({ dir: makeDir('other'), title: 'Dungeon Crawler Carl' })
      await addItems([id2])
      await runAll()
      expect((await manager.reject(id2)).status).to.equal('done')
      expect(epub.start.calledOnce).to.equal(true)
    })

    it('approve and reject refuse when there is nothing to review', async () => {
      const id = await createItem()
      let error
      try {
        await manager.approve(id)
      } catch (e) {
        error = e
      }
      expect(error).to.be.instanceOf(AutoPipelineManager.PipelineError)
      expect(error.status).to.equal(409)
    })

    it("without a usable Audible source a clearly bad chapter is replaced by the files' chapters, through review only", async () => {
      bookFinder.chapters = audibleChapters({ runtimeMs: (T + 120) * 1000 })
      const id = await createItem({ asin: ASIN, chapters: [{ id: 0, title: 'part0', start: 0, end: T }] })
      // one embedded chapter in one file is what the scanner makes; here there are 4 files, so it is a user chapter that is clearly bad
      await addItems([id])
      await runAll()
      expect(stateOf(id).status).to.equal('needs-review')
      // the files' four chapters are checked instead of "no chapter source"; a person's list is never replaced unreviewed
      expect(stateOf(id).chapters.source).to.include({ kind: 'scanner', fallbackFrom: 'mismatch', own: 'files' })
      expect(stateOf(id).chapters.blockers).to.include.members(['user-edited', 'current-one-chapter'])
      expect((await getItem(id)).media.chapters).to.have.length(1)
    })

    it("forced over a person's chapters with no fitting Audible list, those chapters are checked, through review only", async () => {
      bookFinder.chapters = audibleChapters({ runtimeMs: (T + 120) * 1000 })
      pauses = [1000, 2000, 3000].map((t) => [t - 2, t + 0.5])
      const edited = scannerChapters().map((c, i) => ({ ...c, title: `Part ${i + 1}` }))
      const id = await createItem({ asin: ASIN, chapters: edited })
      const library = await Database.libraryModel.findByPk(libraryId)
      await manager.runItem(await getItem(id), library, { force: true })
      await runAll()
      expect(stateOf(id).status).to.equal('needs-review')
      expect(stateOf(id).chapters.reason).to.not.equal('no-chapter-source')
      expect(stateOf(id).chapters.source).to.include({ kind: 'scanner', fallbackFrom: 'mismatch', own: 'user' })
      expect(stateOf(id).chapters.blockers).to.include('user-edited')
      expect((await getItem(id)).media.chapters.map((c) => c.title)).to.deep.equal(edited.map((c) => c.title))
    })

    it('with no chapters anywhere the reason names the other edition and the missing chapters', async () => {
      bookFinder.chapters = audibleChapters({ runtimeMs: (T + 1063) * 1000 })
      sinon.stub(manager, 'getScannerChapters').returns([])
      const id = await createItem({ asin: ASIN, chapters: [] })
      await addItems([id])
      await runAll()
      expect(stateOf(id)).to.include({ status: 'needs-review' })
      expect(stateOf(id).chapters).to.include({ result: 'needs-review', reason: 'no-chapter-source', why: 'other-edition', own: 'none', current: 'none' })
      expect(stateOf(id).reason).to.equal(`chapters: no chapter list fits this edition: Audible's chapters for ${ASIN} are for another edition (18 min longer than this audio), and neither the book nor its files have chapters`)
      expect(detectCalls).to.equal(0)
    })

    it('falls back to checking scanner chapters when Audible does not fit', async () => {
      bookFinder.chapters = audibleChapters({ runtimeMs: (T + 120) * 1000 })
      pauses = [1000, 2000, 3000].map((t) => [t - 2, t + 0.5])
      speech.headingFor = (start) => `part${Math.round(start / FILE_SEC)}`
      const id = await createItem({ asin: ASIN })
      await setLibrarySettings({ autoEpub: false })
      await addItems([id])
      await runAll()
      expect(stateOf(id).chapters.source).to.include({ kind: 'scanner', fallbackFrom: 'mismatch', chapters: 5, groups: 5 })
      expect(stateOf(id).chapters).to.include({ result: 'kept', reason: 'already-correct', current: 'scanner' })
      // checked and kept: recognised as the pipeline's from now on (item health no longer calls them unchecked)
      const files = (await getItem(id)).media.chapters.map((c) => ({ title: c.title, start: c.start, end: c.end }))
      expect(stateOf(id).chapters.appliedHash).to.equal(chapterPlan.chaptersHash(files))
    })

    // We'll Prescribe You a Cat, The Heaven & Earth Grocery Store, Zodiac Academy 8.5: the files' embedded chapters are
    // Audible's own list (an aligned source, runtime a few ms off); the check finds them right and keeps them
    const filesAreAudibles = () => {
      bookFinder.chapters = audibleChapters({ starts: [0, 1000, 2000, 3000], titles: ['part0', 'part1', 'part2', 'part3'] })
      pauses = [1000, 2000, 3000].map((t) => [t - 2, t + 0.5])
      speech.headingFor = (start) => `part${Math.round(start / FILE_SEC)}`
    }
    const needsWork = async (id) => (await manager.findNeedsWork(await Database.libraryModel.findByPk(libraryId), { checkCanAccessLibraryItem: () => true })).find((i) => i.libraryItemId === id)

    it('file chapters equal to an aligned Audible list, checked and kept: the pipeline\'s from now on, not chapters from the files', async () => {
      filesAreAudibles()
      const id = await createItem({ asin: ASIN })
      await setLibrarySettings({ autoEpub: false })
      expect((await needsWork(id)).issues).to.deep.equal(['chapters-from-files'])
      await addItems([id])
      await runAll()
      expect(stateOf(id).status).to.equal('done')
      expect(stateOf(id).chapters.source).to.include({ kind: 'aligned', asin: ASIN })
      expect(stateOf(id).chapters).to.include({ result: 'kept', reason: 'already-correct', current: 'scanner' })
      const files = (await getItem(id)).media.chapters.map((c) => ({ title: c.title, start: c.start, end: c.end }))
      expect(stateOf(id).chapters.appliedHash).to.equal(chapterPlan.chaptersHash(files))
      expect(await needsWork(id)).to.equal(undefined)
      const updates = events('item_updated').length

      // a later run sees its own checked chapters, keeps them and writes nothing
      await manager.runItem(await getItem(id), await Database.libraryModel.findByPk(libraryId))
      await runAll()
      expect(stateOf(id).chapters).to.include({ result: 'kept', reason: 'already-correct', current: 'pipeline' })
      expect(stateOf(id).chapters.appliedHash).to.equal(chapterPlan.chaptersHash(files))
      expect(await needsWork(id)).to.equal(undefined)
      expect(events('item_updated')).to.have.length(updates)
    })

    it('a dry run that would keep the file chapters records nothing: they still come from the files', async () => {
      filesAreAudibles()
      await setLibrarySettings({ mode: 'dryRun', autoEpub: false })
      const id = await createItem({ asin: ASIN })
      await addItems([id])
      await runAll()
      expect(stateOf(id).chapters).to.include({ result: 'kept', reason: 'already-correct', current: 'scanner', appliedHash: null })
      expect((await needsWork(id)).issues).to.deep.equal(['chapters-from-files'])
    })

    it('file chapters the check would move are applied, never kept as already correct', async () => {
      // negative: the same files, Audible's starts 1 s later than the file joints (and heard there)
      bookFinder.chapters = audibleChapters({ starts: [0, 1001, 2001, 3001], titles: ['part0', 'part1', 'part2', 'part3'] })
      pauses = [1001, 2001, 3001].map((t) => [t - 2, t + 0.5])
      speech.headingFor = (start) => `part${Math.round(start / FILE_SEC)}`
      const id = await createItem({ asin: ASIN })
      await setLibrarySettings({ autoEpub: false })
      await addItems([id])
      await runAll()
      expect(stateOf(id).chapters.reason).to.not.equal('already-correct')
    })

    it('a second run over file chapters the pipeline checked checks them again instead of finding no chapter source', async () => {
      bookFinder.chapters = audibleChapters({ runtimeMs: (T + 120) * 1000 })
      pauses = [1000, 2000, 3000].map((t) => [t - 2, t + 0.5])
      speech.headingFor = (start) => `part${Math.round(start / FILE_SEC)}`
      const id = await createItem({ asin: ASIN })
      await setLibrarySettings({ autoEpub: false })
      await addItems([id])
      await runAll()
      expect(stateOf(id).chapters).to.include({ result: 'kept', reason: 'already-correct' })
      const updates = events('item_updated').length

      await manager.runItem(await getItem(id), await Database.libraryModel.findByPk(libraryId))
      await runAll()
      expect(stateOf(id).status).to.equal('done')
      expect(stateOf(id).chapters.source).to.include({ kind: 'scanner', fallbackFrom: 'mismatch' })
      expect(stateOf(id).chapters).to.include({ result: 'kept', reason: 'already-correct', current: 'pipeline' })
      expect(events('item_updated')).to.have.length(updates)
    })

    it('a near Audible source (within 30 s) is never applied without review', async () => {
      bookFinder.chapters = audibleChapters({ runtimeMs: (T + 20) * 1000 })
      const id = await createItem({ asin: ASIN })
      await addItems([id])
      await runAll()
      expect(stateOf(id).status).to.equal('needs-review')
      expect(stateOf(id).chapters.blockers).to.include('source-near')
    })

    it('a near Audible source with every start confirmed waits for a spot check, tied to the chapters it replaces', async () => {
      bookFinder.chapters = audibleChapters({ runtimeMs: (T + 20) * 1000 })
      const id = await createItem({ asin: ASIN })
      await setLibrarySettings({ autoEpub: false })
      await addItems([id])
      await runAll()
      const state = stateOf(id)
      expect(state.status).to.equal('needs-review')
      expect(state.chapters).to.include({ result: 'needs-review', reason: 'spot-check' })
      expect(state.chapters.failing).to.deep.equal([])
      expect(state.chapters.blockers).to.deep.equal(['source-near'])
      const files = (await getItem(id)).media.chapters.map((c) => ({ title: c.title, start: c.start, end: c.end }))
      expect(state.chapters.spotCheck).to.deep.equal({ why: 'source-near', diffSec: 20, variant: state.chapters.source.variant, currentHash: chapterPlan.chaptersHash(files) })
      expect(state.reason).to.match(/^chapters: spot check: all \d+ chapter starts checked; the Audible list runs 20s off the audio/)
      expect((await manager.getProposal(id)).spotCheck).to.include({ why: 'source-near', diffSec: 20 })
      // nothing applied, and the review still approves it
      expect(files).to.have.length(4)
      await manager.approve(id)
      expect(stateOf(id).chapters.result).to.equal('approved')
    })

    it('a near Audible source with a flagged chapter is a normal review, not a spot check', async () => {
      bookFinder.chapters = audibleChapters({ runtimeMs: (T + 20) * 1000 })
      speech.late.add('Chapter 2')
      const id = await createItem({ asin: ASIN })
      await addItems([id])
      await runAll()
      expect(stateOf(id).status).to.equal('needs-review')
      expect(stateOf(id).chapters.failing).to.not.be.empty
      expect(stateOf(id).chapters).to.not.have.property('spotCheck')
      expect(stateOf(id).chapters.reason).to.not.equal('spot-check')
      expect((await manager.getProposal(id)).spotCheck).to.equal(undefined)
    })

    it('does not snap while MP3 files need a seek index repair, and never repairs them itself', async () => {
      const getStatus = sinon.stub().resolves({ needsRepairCount: 2, maxDrift: 43.38 })
      const startRepair = sinon.stub()
      apiRouter.mp3SeekIndexManager = { getStatus, startRepair, measure: async () => {} }
      const id = await createItem({ asin: ASIN })
      await addItems([id])
      await runAll()
      expect(stateOf(id).status).to.equal('needs-review')
      expect(stateOf(id).chapters).to.include({ result: 'needs-review', reason: 'needs-seek-index-repair' })
      expect(stateOf(id).chapters.seekIndex).to.deep.equal({ files: 2, maxDrift: 43.4 })
      expect(detectCalls).to.equal(0)
      expect(startRepair.called).to.be.false
      expect((await getItem(id)).media.chapters).to.have.length(4)
    })

    it('without chapterbot the chapters always go to review', async () => {
      speechClient.configured = false
      const id = await createItem()
      await addItems([id])
      await runAll()
      expect(stateOf(id)).to.include({ status: 'needs-review' })
      expect(stateOf(id).chapters.blockers).to.include('speech-check-unavailable')
      expect((await getItem(id)).media.chapters).to.have.length(4)
    })

    it('a busy sidecar backs off and retries only the speech check', async () => {
      speech.busyCalls = 2
      const id = await createItem()
      await addItems([id])
      await manager.drain()
      clock += 60 * 1000
      await manager.drain()
      expect(stateOf(id)).to.include({ status: 'queued', step: 'chapters', reason: 'chapterbot busy, speech check retry 1 of 5' })
      expect(stateOf(id).notBefore).to.equal(clock + 2 * 60 * 1000)
      const snapCalls = detectCalls
      expect(snapCalls).to.be.above(0)

      clock += 2 * 60 * 1000
      await manager.drain()
      expect(stateOf(id).reason).to.equal('chapterbot busy, speech check retry 2 of 5')
      expect(stateOf(id).notBefore).to.equal(clock + 5 * 60 * 1000)

      clock += 5 * 60 * 1000
      await manager.drain()
      expect(stateOf(id).chapters.result).to.equal('applied')
      // the silence detection ran once
      expect(detectCalls).to.equal(snapCalls)
      expect(fs.existsSync(Path.join(root, id, 'analysis.json'))).to.equal(false)
    })

    it('placeholder titles one ahead of the spoken numbers: titles from the speech, a dropped number heard in a context clip', async () => {
      // Peck & Peck: Audible counts the opening credits as "Chapter 1", the narrator reads "One." at Audible's "Chapter 2"
      const starts = [0, 120, 1500, 2300, 3200]
      pauses = starts.slice(1).map((t) => [t - 2, t + 1])
      bookFinder.chapters = audibleChapters({ starts, titles: starts.map((_, i) => `Chapter ${i + 1}`) })
      const spoken = { 120: 'One. I have been called a thief.', 1500: 'Two. In the spring.', 2295.5: 'and so it ended. Three. The next day.', 3200: 'Four. Career week.' }
      speechClient.verify = sinon.spy(async ({ starts: asked }) => ({
        model: 'fake',
        // Whisper drops the number after the silence at 2300; a clip from the previous sentence has it
        results: asked.map((start) => ({ start, before: 'and so it ended.', after: spoken[start] || (Math.abs(start - 2300) < 0.01 ? 'The next day.' : 'Something else entirely.') }))
      }))
      const id = await createItem({ asin: ASIN })
      await addItems([id])
      await runAll()

      const state = stateOf(id)
      expect(state.chapters).to.include({ result: 'applied', count: 5 })
      expect(state.chapters.retitled).to.deep.equal({ offset: 1, titles: 5, suggested: 0 })
      const li = await getItem(id)
      expect(li.media.chapters.map((c) => [c.title, c.start])).to.deep.equal([
        ['Opening Credits', 0],
        ['Chapter 1', 120],
        ['Chapter 2', 1500],
        ['Chapter 3', 2300],
        ['Chapter 4', 3200]
      ])
      // one speech check, then a second listen for 2300 only, from 2.5 s before its pause
      expect(speechClient.verify.callCount).to.equal(2)
      expect(speechClient.verify.secondCall.args[0]).to.include({ beforeSec: 1, afterSec: 12 })
      expect(speechClient.verify.secondCall.args[0].starts).to.deep.equal([2295.5])
    })

    it('placeholder titles whose offset is not confirmed at a start go to review with the suggested titles', async () => {
      const starts = [0, 120, 1500, 2300, 3200]
      pauses = starts.slice(1).map((t) => [t - 2, t + 1])
      bookFinder.chapters = audibleChapters({ starts, titles: starts.map((_, i) => `Chapter ${i + 1}`) })
      // the last section has no number and no credits: the offset number is only a suggestion
      const spoken = { 120: 'One. I have been called a thief.', 1500: 'Two. In the spring.', 2300: 'Three. The next day.' }
      speechClient.verify = sinon.spy(async ({ starts: asked }) => ({ model: 'fake', results: asked.map((start) => ({ start, before: 'and so it ended.', after: spoken[start] || 'Something else entirely.' })) }))
      const id = await createItem({ asin: ASIN })
      await addItems([id])
      await runAll()

      const state = stateOf(id)
      expect(state).to.include({ status: 'needs-review' })
      expect(state.chapters.failing).to.deep.equal([{ index: 4, why: ['heading-not-heard', 'title-unconfirmed'] }])
      // the confirmed titles are applied, the last one keeps its title and start until the review
      const li = await getItem(id)
      expect(li.media.chapters.map((c) => c.title)).to.deep.equal(['Opening Credits', 'Chapter 1', 'Chapter 2', 'Chapter 3', 'Chapter 5'])
      const proposal = await manager.getProposal(id)
      expect(proposal.proposedChapters.map((c) => c.title)).to.deep.equal(['Opening Credits', 'Chapter 1', 'Chapter 2', 'Chapter 3', 'Chapter 4'])
    })

    describe('heading search (chapterLocate) in the speech check', () => {
      // Orbital / Red Rising Parts III-IV: the narrator reads each heading 9-13 s after Audible's start, which lies in a
      // short pause in the middle of a sentence (under reanchor's 10 s step, and past what the plain 10 s clip hears)
      const DRIFT = [0, 9, 10.5, 12, 13]
      const headingAt = BOOK_STARTS.map((t, i) => t + DRIFT[i])
      /** filler every second, the heading words at headingAt, silence in the pauses */
      function bookWords() {
        const words = []
        for (let t = 0; t < T; t += 1) {
          if (pauses.some(([s, e]) => t + 0.6 > s && t < e)) continue
          if (headingAt.some((h, i) => i > 0 && t >= h - 0.2 && t < h + 1.2)) continue
          words.push([t, t + 0.6, 'filler'])
        }
        headingAt.forEach((h, i) => {
          if (i === 0) return
          words.push([h + 0.05, h + 0.45, 'Chapter'])
          words.push([h + 0.45, h + 0.9, `${i}.`])
        })
        return words.sort((a, b) => a[0] - b[0])
      }

      beforeEach(() => {
        // a 0.8 s breath at Audible's start (mid-sentence) and the 1.6 s pause the heading follows
        pauses = BOOK_STARTS.slice(1).flatMap((t, k) => [
          [t - 0.4, t + 0.4],
          [headingAt[k + 1] - 1.6, headingAt[k + 1]]
        ])
        speechClient.verify = sinon.spy(async ({ starts, beforeSec = 8, afterSec = 10 }) => {
          const words = bookWords()
          const text = (from, to) =>
            words
              .filter((w) => w[1] > from && w[1] <= to)
              .map((w) => w[2])
              .join(' ')
          return { model: 'fake', results: starts.map((start) => ({ start, before: text(start - beforeSec, start), after: text(start, start + afterSec) })) }
        })
      })

      it('without /v1/transcribe the plain check only reports the headings it does not hear at the start', async () => {
        const id = await createItem({ asin: ASIN })
        await addItems([id])
        await runAll()
        expect(stateOf(id)).to.include({ status: 'needs-review' })
        expect(stateOf(id).chapters.failing.length).to.be.above(0)
      })

      it('finds each heading, puts its start on the pause before it and applies the chapters', async () => {
        speechClient.transcribe = sinon.spy(async ({ ranges }) => {
          const words = bookWords()
          return { model: 'fake', results: ranges.map(({ start, length }) => ({ start, length, text: '', words: words.filter((w) => w[0] >= start && w[0] < start + length) })) }
        })
        const id = await createItem({ asin: ASIN })
        await addItems([id])
        await runAll()

        const state = stateOf(id)
        expect(state.chapters).to.include({ result: 'applied', count: 5 })
        const li = await getItem(id)
        // leadSec before the end of the pause each heading follows
        expect(li.media.chapters.map((c) => c.start)).to.deep.equal([0, ...headingAt.slice(1).map((h) => h - 0.25)])
        // the plain check first (one request), then the heading search for the starts it did not confirm
        expect(speechClient.verify.callCount).to.equal(1)
        expect(speechClient.transcribe.called).to.equal(true)
        expect(
          Logger.info
            .getCalls()
            .map((c) => String(c.args[0]))
            .join(' | ')
        ).to.match(/4 starts put on the pause before their heading/)
      })

      it('searches the starts the plain check did not confirm, except where another chapter number is heard', () => {
        const c = (title, confidence = 'high') => ({ index: 3, title, proposedStart: 500, reason: 'inside-pause', confidence })
        const v = (speech, confidence = null) => ({ speech: { expected: true, late: false, early: false, heard: null, heading: false, ...speech }, confidence })
        expect(manager.needsLocate(c('Chapter 3'), v({ heading: true, heard: 'Chapter 3' }))).to.equal(false)
        expect(manager.needsLocate(c('Chapter 3', 'medium'), v({ heading: true, heard: 'Chapter 3' }))).to.equal(true)
        expect(manager.needsLocate(c('Orbit 6'), v({}))).to.equal(true)
        expect(manager.needsLocate(c('Chapter 3'), v({ heading: true, late: true }))).to.equal(true)
        expect(manager.needsLocate(c('End Credits'), v({ expected: false }))).to.equal(false)
        // Peck & Peck: the list is two ahead of the spoken numbers (retitled from the speech)
        expect(manager.needsLocate(c('Chapter 88'), v({ heard: 'Chapter 86' }))).to.equal(false)
        // Red Rising Part IV: Whisper made "Chapter 1" of the music after the file joint
        expect(manager.needsLocate(c('Part IV Reaper'), v({ heard: 'Chapter 1' }))).to.equal(true)
      })

      it('a restart between chunks keeps the located verdicts; the placement runs once every chunk is in', async () => {
        speechClient.transcribe = sinon.spy(async ({ ranges }) => {
          const words = bookWords()
          return { model: 'fake', results: ranges.map(({ start, length }) => ({ start, length, text: '', words: words.filter((w) => w[0] >= start && w[0] < start + length) })) }
        })
        const id = await createItem({ asin: ASIN })
        const item = await getItem(id)
        const timeline = chapterSnap.buildTimeline(item.media.includedAudioFiles)
        const snap = await manager.runSnapRounds({ libraryItemId: id, timeline, T, chapters: BOOK_STARTS.map((start, i) => ({ title: BOOK_TITLES[i], start })), itemChapters: item.media.chapters })
        const speech = {}
        await manager.runSpeechCheck({ snap, timeline, speech })
        expect(Object.keys(speech)).to.have.members(['1', '2', '3', '4'])
        // the plain verdict stays, the heading search's is kept beside it
        expect(speech['2'].speech.heading).to.not.equal(true)
        expect(speech['2'].locate).to.include({ headingAt: headingAt[2] + 0.05 })
        // stored verdicts are the next chunk's anchors
        expect(manager.locatedAnchors(snap, speech).map((a) => a.ref)).to.deep.equal(BOOK_STARTS.slice(1))
        const placed = await manager.placeLocated({ snap, speech, timeline, T })
        // the located starts take the speech heard at their heading
        expect(speech['2'].speech.heading).to.equal(true)
        expect(speech['2'].plain.speech.heading).to.not.equal(true)
        const merged = manager.mergeSpeech(snap, speech, placed)
        expect(merged.chapters.slice(1).map((c) => [c.proposedStart, c.reason, c.confidence])).to.deep.equal(headingAt.slice(1).map((h) => [h - 0.25, 'heading-located', 'high']))
        expect(merged.proposedChapters.map((c) => c.start)).to.deep.equal([0, ...headingAt.slice(1).map((h) => h - 0.25)])
        expect(merged.proposedChapters[0].end).to.equal(headingAt[1] - 0.25)
        // without placements nothing moves (an analysis saved by an older server)
        expect(manager.mergeSpeech(snap, speech).chapters.map((c) => c.proposedStart)).to.deep.equal(snap.chapters.map((c) => c.proposedStart))
      })

      it("judges a section shorter than its after clip on its own speech (Margo's Got Money Troubles Dedication)", () => {
        const ch = (index, title, start, end) => ({ index, id: index, title, originalStart: start, proposedStart: start, delta: 0, changed: false, pause: index ? { start: start - 3, end: start + 0.3, duration: 3.3 } : null, reason: index ? 'inside-pause' : 'first-chapter', confidence: 'high', trackIndex: 0, speech: null, end })
        const snap = {
          complete: true,
          duration: 1800,
          stats: { failedSegments: 0 },
          chapters: [ch(0, 'Opening Credits', 0), ch(1, 'Dedication', 40.634), ch(2, 'Chapter One', 44.929), ch(3, 'Chapter Two', 1701.185)],
          proposedChapters: [
            { title: 'Opening Credits', start: 0, end: 40.634 },
            { title: 'Dedication', start: 40.634, end: 44.929 },
            { title: 'Chapter One', start: 44.929, end: 1701.185 },
            { title: 'Chapter Two', start: 1701.185, end: 1800 }
          ]
        }
        const verdict = (title, before, after) => ({ speech: chapterbotSpeech.assessSpeech(title, before, after), confidence: null })
        const speech = {
          1: verdict('Dedication', '', 'for you. Chapter 1 You are about to begin listening to a new book.'),
          2: verdict('Chapter One', 'For you.', 'Chapter 1 You are about to begin listening to a new book and to be honest you are a little tense'),
          3: verdict('Chapter Two', 'ice of reality splintering around us.', 'Chapter 2 Mark had two kids a four-year-old named Lizzie')
        }
        const before = chapterPlan.evaluatePolicy({ source: 'aligned', snap: { ...snap, chapters: snap.chapters.map((c) => ({ ...c, speech: speech[String(c.index)]?.speech || null })) } })
        expect(before.failing).to.deep.equal([{ index: 1, why: ['heard-other-heading'] }])
        const merged = manager.mergeSpeech(snap, speech)
        expect(merged.chapters[1].speech).to.include({ after: 'for you.', heard: null, expected: false })
        expect(merged.chapters[2].speech).to.include({ heard: 'Chapter 1', heading: true })
        expect(chapterPlan.evaluatePolicy({ source: 'aligned', snap: merged })).to.include({ apply: true })
        // the stored verdicts are left as the sidecar gave them
        expect(speech['1'].speech.heard).to.equal('Chapter 1')
      })
    })

    it('gives up after 6 tries: needs review, speech check unavailable', async () => {
      speech.busyCalls = 100
      const id = await createItem()
      await addItems([id])
      await runAll()
      expect(stateOf(id)).to.include({ status: 'needs-review' })
      expect(stateOf(id).chapters.blockers).to.include('speech-check-unavailable')
      expect(speechClient.verify.callCount).to.equal(6)
    })

    it('while chapterbot reports itself healthy, a busy sidecar is retried past the backoff list instead of giving up', async () => {
      speech.busyCalls = 9
      speechClient.advertisedFeatures = () => ['chapterbotVerify']
      const id = await createItem()
      await addItems([id])
      await runAll(60)
      expect(stateOf(id).chapters.result).to.equal('applied')
      // 9 busy answers, then the check
      expect(speechClient.verify.callCount).to.equal(10)
    })

    it('a speech check that runs out of time but checks some starts goes on until every start is checked, without a try', async () => {
      // the sidecar answers only the first start of each request (as if the deadline cut the rest)
      const verify = speechClient.verify
      speechClient.verify = sinon.spy(async (args) => verify({ ...args, starts: args.starts.slice(0, 1) }))
      const queued = sinon.spy(manager, 'queued')
      const id = await createItem()
      await addItems([id])
      await runAll()
      expect(stateOf(id).chapters.result).to.equal('applied')
      expect(speechClient.verify.callCount).to.equal(BOOK_STARTS.length - 1)
      // never queued for a speech check retry
      expect(queued.getCalls().some((c) => /speech check/.test(String(c.args[2])))).to.equal(false)
    })

    it('waits for a free chapter snap slot', async () => {
      const a = chapterSnapRunner.acquire('other-1', 'u1')
      const b = chapterSnapRunner.acquire('other-2', 'u2')
      const id = await createItem({ asin: ASIN })
      await addItems([id])
      await manager.drain()
      clock += 60 * 1000
      await manager.drain()
      expect(stateOf(id)).to.include({ status: 'queued', step: 'chapters', reason: 'waiting for a chapter snap slot' })
      a.release()
      b.release()
      await runAll()
      expect(stateOf(id).chapters.result).to.equal('applied')
    })

    it('runs the snap again for not-analysed chapters (retry contract)', async () => {
      const real = chapterSnapRunner.runSnap
      const calls = []
      manager.snapRunner = {
        acquire: chapterSnapRunner.acquire,
        runSnap: async (params) => {
          calls.push(params.indexes ? [...params.indexes] : null)
          // the first round runs out of time after the first segments
          return real({ ...params, deadlineMs: calls.length === 1 ? 0 : params.deadlineMs })
        }
      }
      const id = await createItem({ asin: ASIN })
      await setLibrarySettings({ autoEpub: false })
      await addItems([id])
      await runAll()
      expect(calls[0]).to.equal(null)
      expect(calls[1]).to.deep.equal([1, 2, 3, 4])
      expect(stateOf(id).chapters.result).to.equal('applied')
    })

    it('throws the analysis away when the audio changed before the chapters are applied', async () => {
      const id = await createItem({ asin: ASIN })
      let changed = false
      let firstPass = 0
      const original = speechClient.verify
      speechClient.verify = sinon.spy(async (args) => {
        if (!changed) {
          changed = true
          firstPass = detectCalls
          const li = await getItem(id)
          li.media.audioFiles = li.media.audioFiles.map((af, i) => (i === 3 ? { ...af, metadata: { ...af.metadata, size: 2000 } } : af))
          li.media.changed('audioFiles', true)
          await li.media.save()
        }
        return original(args)
      })
      await addItems([id])
      await manager.drain()
      clock += 60 * 1000
      await manager.drain()
      // first pass: analysed, the apply saw another fingerprint and queued the step again; second pass applied
      expect(stateOf(id).chapters.result).to.equal('applied')
      expect(firstPass).to.be.above(0)
      expect(detectCalls).to.equal(firstPass * 2)
      expect(await manager.listBackups(id)).to.have.length(1)
    })
  })

  describe('EPUB', () => {
    it('one pipeline EPUB job at a time; the next one starts when it ends', async () => {
      const id1 = await createItem()
      const id2 = await createItem({ dir: makeDir('two') })
      await addItems([id1, id2])
      await runAll()
      expect(epub.start.callCount).to.equal(1)
      expect(stateOf(id1)).to.include({ status: 'epub' })
      expect(stateOf(id1).epub.result).to.equal('running')
      expect(stateOf(id2)).to.include({ status: 'epub', reason: 'waiting for the EPUB lane' })
      expect(stateOf(id2).epub).to.deep.equal({ result: 'queued' })
      expect(stateOf(id2).chapters.result).to.equal('applied')

      await epub.end(id1, 'failed', { error: 'Chapterbot: audio_failed' })
      expect(stateOf(id1)).to.include({ status: 'failed', reason: 'EPUB failed: Chapterbot: audio_failed' })
      await runAll()
      expect(epub.start.callCount).to.equal(2)
      expect(stateOf(id2).epub.result).to.equal('running')
    })

    it('starts pipeline EPUBs only in the quiet hours; one that is running when they end finishes', async () => {
      await setLibrarySettings({ sweepStart: '01:00', sweepEnd: '06:00' })
      const at = (day, h, m = 0) => new Date(2026, 9, day, h, m).getTime()
      clock = at(29, 12)
      const id1 = await createItem({ asin: ASIN })
      const id2 = await createItem({ asin: ASIN, dir: makeDir('two') })
      await addItems([id1, id2])
      await manager.drain()
      clock += 60 * 1000
      await manager.drain()
      expect(epub.start.called).to.be.false
      expect(stateOf(id1)).to.include({ status: 'epub', reason: "waiting for tonight's window (01:00-06:00)", notBefore: at(30, 1) })

      clock = at(30, 5, 30)
      await manager.drain()
      expect(epub.start.callCount).to.equal(1)
      clock = at(30, 6, 30)
      await epub.end(id1, 'done')
      await manager.drain()
      expect(epub.start.callCount).to.equal(1)
      expect(stateOf(id2)).to.include({ status: 'epub', notBefore: at(31, 1) })

      // quiet hours moved earlier: the waiting EPUB looks at the new window at once
      clock = at(30, 22)
      const library = await Database.libraryModel.findByPk(libraryId)
      const previous = library.settings.autoPipeline
      await setLibrarySettings({ sweepStart: '21:00', sweepEnd: '23:00' })
      await manager.onLibrarySettingsChanged(await Database.libraryModel.findByPk(libraryId), previous)
      await manager.drain()
      expect(epub.start.callCount).to.equal(2)
    })

    it('backs off while chapterbot has too many jobs', async () => {
      epub.busy = 1
      const id = await createItem({ asin: ASIN })
      await addItems([id])
      await manager.drain()
      clock += 60 * 1000
      await manager.drain()
      expect(stateOf(id)).to.include({ status: 'epub', reason: 'chapterbot busy, EPUB retry 1 of 6' })
      expect(stateOf(id).epub).to.deep.equal({ result: 'queued', tries: 1 })
      await runAll()
      expect(stateOf(id).epub.result).to.equal('running')
    })

    it('skips a book that already has an ebook', async () => {
      const id = await createItem({ asin: ASIN, ebook: true })
      await addItems([id])
      await runAll()
      expect(stateOf(id)).to.include({ status: 'done' })
      expect(stateOf(id).epub).to.deep.equal({ result: 'skipped', reason: 'has-ebook' })
      expect(epub.start.called).to.equal(false)
    })
  })

  describe('dry run', () => {
    it('runs every read step and writes nothing to the item', async () => {
      await setLibrarySettings({ mode: 'dryRun' })
      const id = await createItem()
      const before = await getItem(id)
      await addItems([id])
      await runAll()
      const state = stateOf(id)
      expect(state).to.include({ status: 'done', dryRun: true })
      expect(state.would).to.equal(`would match ${ASIN} at 100 %; would apply 5 chapters; would build an EPUB`)
      expect(bookFinder.findChapters.calledOnceWith(ASIN, 'us')).to.equal(true)
      expect(speechClient.verify.called).to.equal(true)
      expect(detectCalls).to.be.above(0)

      const after = await getItem(id)
      expect(after.media.asin).to.equal(null)
      expect(after.media.chapters).to.deep.equal(before.media.chapters)
      expect(after.media.title).to.equal(before.media.title)
      expect(epub.start.called).to.equal(false)
      expect(await manager.listBackups(id)).to.have.length(0)
      expect(events('item_updated')).to.have.length(0)
      expect(fs.existsSync(Path.join(metadataDir, 'items', id))).to.equal(false)
      expect(fs.readdirSync(itemDir).sort()).to.deep.equal(['part0.mp3', 'part1.mp3', 'part2.mp3', 'part3.mp3'])
    })

    it('reports a review it would need, and cannot be approved', async () => {
      await setLibrarySettings({ mode: 'dryRun' })
      speech.late.add('Chapter 3')
      const id = await createItem()
      await addItems([id])
      await runAll()
      expect(stateOf(id)).to.include({ status: 'needs-review', dryRun: true })
      expect(stateOf(id).would).to.equal('would match B08BX5HZ5M at 100 %; would apply 4 chapters, 1 wait for review')
      expect((await getItem(id)).media.chapters).to.have.length(4)
      let error
      try {
        await manager.approve(id)
      } catch (e) {
        error = e
      }
      expect(error.status).to.equal(409)
    })

    it('switching from dry run to on clears the dry-run results', async () => {
      await setLibrarySettings({ mode: 'dryRun' })
      const id = await createItem()
      await addItems([id])
      await runAll()
      expect(manager.states.has(id)).to.equal(true)
      const library = await setLibrarySettings({ mode: 'on' })
      await manager.onLibrarySettingsChanged(library, { ...defaultAutoPipelineSettings(), mode: 'dryRun' })
      expect(manager.states.has(id)).to.equal(false)
      expect(fs.existsSync(Path.join(root, id, 'state.json'))).to.equal(false)
      // a manual run queues it again, for real now
      await manager.runLibrary(library, 'unprocessed')
      expect(stateOf(id)).to.include({ dryRun: false, status: 'queued' })
    })
  })

  describe('restart', () => {
    it('a step that was running starts again after a restart', async () => {
      const id = await createItem({ asin: ASIN })
      await setLibrarySettings({ autoEpub: false })
      // the snap never returns: the server "stops" in the middle of the chapters step
      let hung = null
      manager.snapRunner = { acquire: () => ({ ok: true, release: () => {} }), runSnap: () => new Promise((resolve, reject) => (hung = reject)) }
      await addItems([id])
      await manager.drain()
      clock += 60 * 1000
      const stuck = manager.drain()
      // wait for the snap to start (a fixed sleep was flaky under load)
      for (let i = 0; i < 100 && !hung; i++) await new Promise((r) => setTimeout(r, 10))
      expect(hung).to.be.a('function')
      const onDisk = JSON.parse(fs.readFileSync(Path.join(root, id, 'state.json'), 'utf8'))
      expect(onDisk).to.include({ status: 'chapters', step: 'chapters' })

      // new process
      const restarted = await newManager()
      expect(restarted.states.get(id)).to.include({ status: 'queued', step: 'chapters', reason: 'resumed after a restart' })
      await restarted.drain()
      expect(restarted.states.get(id).chapters.result).to.equal('applied')
      await restarted.reset()

      hung(new Error('server stopped')) // let the old worker end
      await stuck.catch(() => {})
    })

    it('a restart in the middle of the speech check keeps the snap and the checked chapters', async () => {
      speech.busyCalls = 1
      const id = await createItem({ asin: ASIN })
      await setLibrarySettings({ autoEpub: false })
      await addItems([id])
      await manager.drain()
      clock += 60 * 1000
      await manager.drain()
      expect(stateOf(id).reason).to.equal('chapterbot busy, speech check retry 1 of 5')
      const snapCalls = detectCalls
      await manager.reset()

      const restarted = await newManager()
      expect(restarted.states.get(id)).to.include({ status: 'queued', step: 'chapters' })
      clock += 2 * 60 * 1000
      await restarted.drain()
      expect(restarted.states.get(id).chapters.result).to.equal('applied')
      expect(detectCalls).to.equal(snapCalls)
      manager = restarted
    })

    it('an EPUB job that ended while the server was down is picked up; a lost one fails', async () => {
      const id = await createItem({ asin: ASIN })
      await addItems([id])
      await runAll()
      expect(stateOf(id).epub.result).to.equal('running')
      await manager.reset()
      epub.records.get(id).status = 'done'
      epub.records.get(id).fileName = 'x (from audio).epub'
      const restarted = await newManager()
      expect(restarted.states.get(id)).to.include({ status: 'done' })
      expect(restarted.states.get(id).epub).to.include({ result: 'done', fileName: 'x (from audio).epub' })
      await restarted.reset()

      // lost: the EPUB manager does not know the job any more
      const id2 = await createItem({ asin: ASIN, dir: makeDir('ebook') })
      manager = await newManager()
      await addItems([id2])
      await runAll()
      await manager.reset()
      epub.records.clear()
      manager = await newManager()
      expect(manager.states.get(id2)).to.include({ status: 'failed', reason: 'EPUB job was lost in a server restart' })
    })

    it('forgets items that no longer exist', async () => {
      const id = await createItem({ asin: ASIN })
      await addItems([id])
      await manager.reset()
      await Database.libraryItemModel.destroy({ where: { id } })
      manager = await newManager()
      expect(manager.states.size).to.equal(0)
      expect(fs.existsSync(Path.join(root, id))).to.equal(false)
    })
  })

  describe('queue management and undo', () => {
    it('dismiss removes the state but keeps the backups; restore puts the old chapters back with its own backup', async () => {
      const id = await createItem()
      await setLibrarySettings({ autoEpub: false })
      await addItems([id])
      await runAll()
      expect((await getItem(id)).media.chapters).to.have.length(5)
      const [backup] = await manager.listBackups(id)

      const result = await manager.restoreBackup(await getItem(id), backup.name)
      expect(result).to.include({ restored: backup.name, chapters: 4 })
      expect((await getItem(id)).media.chapters.map((c) => c.title)).to.deep.equal(['part0', 'part1', 'part2', 'part3'])
      const backups = await manager.listBackups(id)
      expect(backups).to.have.length(2)
      expect(backups.find((b) => b.name === result.backup)).to.include({ chapters: 5, source: 'restore' })
      expect(stateOf(id).chapters).to.include({ result: 'restored', appliedHash: null, applied: false })

      expect(await manager.dismiss(id)).to.equal(true)
      expect(manager.states.has(id)).to.equal(false)
      expect(await manager.listBackups(id)).to.have.length(2)
      expect(await manager.dismiss(id)).to.equal(false)
    })

    it('dismiss refuses while an MP3 repair runs on the item', async () => {
      const id = await createItem()
      await addItems([id])
      manager.current = id
      stateOf(id).step = 'repairing'
      try {
        await manager.dismiss(id)
        expect.fail('dismiss should throw')
      } catch (error) {
        expect(error).to.be.instanceOf(AutoPipelineManager.PipelineError)
        expect(error.status).to.equal(409)
      } finally {
        manager.current = null
      }
      expect(manager.states.has(id)).to.equal(true)
      expect(await manager.dismiss(id)).to.equal(true)
    })

    it('dismiss while the worker is on the item cancels the run: the sidecar request is aborted, nothing is written', async () => {
      const id = await createItem()
      const before = (await getItem(id)).media.chapters.map((c) => [c.title, c.start])
      await addItems([id])
      // the first drain is the fingerprint check; then the speech check waits until the cancel aborts it
      await manager.drain()
      clock += 60 * 1000
      let called
      const inVerify = new Promise((resolve) => (called = resolve))
      speechClient.verify = sinon.spy(
        ({ signal }) =>
          new Promise((resolve, reject) => {
            called()
            signal.addEventListener('abort', () => reject(Object.assign(new Error('aborted'), { code: 'aborted' })))
          })
      )
      const running = manager.drain()
      await inVerify
      expect(manager.current).to.equal(id)
      expect(await manager.dismiss(id)).to.equal(true)
      await running
      expect(manager.states.has(id)).to.equal(false)
      expect(manager.current).to.equal(null)
      expect((await getItem(id)).media.chapters.map((c) => [c.title, c.start])).to.deep.equal(before)
      expect(fs.existsSync(Path.join(root, id, 'analysis.json'))).to.equal(false)
      expect(fs.existsSync(Path.join(root, id, 'state.json'))).to.equal(false)
      expect(await manager.listBackups(id)).to.deep.equal([])
      expect(events('pipeline_item_updated').some((e) => e.libraryItemId === id && e.status === 'dismissed')).to.equal(true)
    })

    it('runLibrary queues unprocessed items, or all of them', async () => {
      const id1 = await createItem()
      const id2 = await createItem({ dir: makeDir('two') })
      const library = await Database.libraryModel.findByPk(libraryId)
      await addItems([id1])
      expect(await manager.runLibrary(library, 'unprocessed')).to.deep.equal({ queued: 1 })
      expect(stateOf(id2)).to.include({ trigger: 'manual' })
      expect(await manager.runLibrary(library, 'all')).to.deep.equal({ queued: 2 })
      const summary = manager.getLibrarySummary(library)
      expect(summary).to.include({ mode: 'on', gate: true })
      expect(summary.counts.queued).to.equal(2)
      expect(summary.items.map((s) => s.libraryItemId).sort()).to.deep.equal([id1, id2].sort())
      expect(manager.getLibrarySummary(library, 'done').items).to.have.length(0)
      expect(summary.items[0]).to.not.have.property('waitCheck')
    })

    it('the library scanner hands new items to the pipeline', async () => {
      const id = await createItem()
      const library = await Database.libraryModel.findByPk(libraryId)
      const spy = sinon.stub(AutoPipelineManager, 'onItemsAdded').resolves()
      LibraryScanner.queueForAutoPipeline(library, [{ id }])
      expect(spy.calledOnceWith(library, [id])).to.equal(true)
    })

    it('the first scan of a library queues nothing', async () => {
      const id = await createItem()
      const library = await Database.libraryModel.findByPk(libraryId)
      library.lastScan = null
      await manager.onItemsAdded(library, [id])
      expect(manager.states.has(id)).to.equal(false)
    })
  })

  describe('library mode changes', () => {
    const MODES_BEFORE = () => ({ ...defaultAutoPipelineSettings(), mode: 'on', autoEpub: true })

    it('turning the library off stops the queued books; a manual run goes on; "unprocessed" picks them up again', async () => {
      const id1 = await createItem()
      const id2 = await createItem({ dir: makeDir('two') })
      await addItems([id1])
      await manager.runItem(await getItem(id2), await Database.libraryModel.findByPk(libraryId))
      const library = await setLibrarySettings({ mode: 'off' })
      await manager.onLibrarySettingsChanged(library, MODES_BEFORE())
      expect(stateOf(id1)).to.include({ status: 'skipped', stopped: 'mode-off' })
      await runAll()
      expect(bookFinder.search.callCount).to.equal(1)
      expect((await getItem(id1)).media.asin).to.equal(null)
      expect((await getItem(id2)).media.asin).to.equal(ASIN)
      expect(await manager.runLibrary(library, 'unprocessed')).to.deep.equal({ queued: 1 })
    })

    it('a queued book that is processed after the library was turned off is stopped even without the settings hook', async () => {
      const id = await createItem()
      await addItems([id])
      await setLibrarySettings({ mode: 'off' })
      await runAll()
      expect(stateOf(id)).to.include({ status: 'skipped' })
      expect(bookFinder.search.called).to.equal(false)
    })

    it('switching to dry run makes the rest of a queued book a dry run', async () => {
      const id = await createItem()
      await addItems([id])
      const library = await setLibrarySettings({ mode: 'dryRun' })
      await manager.onLibrarySettingsChanged(library, MODES_BEFORE())
      expect(stateOf(id).dryRun).to.equal(true)
      await runAll()
      expect(stateOf(id)).to.include({ status: 'done', dryRun: true })
      const li = await getItem(id)
      expect(li.media.asin).to.equal(null)
      expect(li.media.chapters).to.have.length(4)
      expect(epub.start.called).to.equal(false)
    })

    it('a change while a step runs: nothing is written, the step runs again under the new mode', async () => {
      const id = await createItem()
      await addItems([id])
      const search = bookFinder.search
      bookFinder.search = sinon.spy(async (...args) => {
        // the user switches to dry run while the Audible search is in flight
        await setLibrarySettings({ mode: 'dryRun' })
        return search(...args)
      })
      await runAll()
      expect((await getItem(id)).media.asin).to.equal(null)
      expect(stateOf(id)).to.include({ status: 'done', dryRun: true })
      expect(stateOf(id).would).to.match(/^would match/)
      expect(stateOf(id).attempts).to.equal(0)
    })

    it('chapters: a switch to off during the analysis writes nothing and keeps the analysis', async () => {
      const id = await createItem({ asin: ASIN })
      await addItems([id])
      const verify = speechClient.verify
      speechClient.verify = sinon.spy(async (...args) => {
        await setLibrarySettings({ mode: 'off' })
        return verify(...args)
      })
      await runAll()
      expect(stateOf(id)).to.include({ status: 'skipped', stopped: 'mode-off' })
      expect((await getItem(id)).media.chapters).to.have.length(4)
      expect(await manager.listBackups(id)).to.have.length(0)
    })
  })

  describe('review fixes', () => {
    it('waits settleMinutes after a book was queued, even when its files carry old modified times', async () => {
      const id = await createItem()
      await addItems([id], { fresh: true })
      await manager.drain()
      expect(stateOf(id)).to.include({ status: 'waiting', reason: 'waiting for the files to settle' })
      expect(stateOf(id).notBefore).to.equal(clock + 5 * 60 * 1000)
      await runAll()
      expect(stateOf(id).match).to.include({ result: 'matched' })
    })

    it('does not match a book with an ISBN when the library skips those', async () => {
      const library = await Database.libraryModel.findByPk(libraryId)
      library.settings = { ...library.settings, skipMatchingMediaWithIsbn: true }
      library.changed('settings', true)
      await library.save()
      const id = await createItem()
      const li = await getItem(id)
      li.media.isbn = '9781234567897'
      await li.media.save()
      await addItems([id])
      await runAll()
      expect(stateOf(id).match).to.include({ result: 'skipped', reason: 'isbn' })
      expect(bookFinder.search.called).to.equal(false)
      expect((await getItem(id)).media.asin).to.equal(null)
    })

    it('an EPUB step waiting for a busy lane does not arm a wake-up timer', async () => {
      manager.autoRun = true
      try {
        manager.states.set('a', { libraryItemId: 'a', status: 'epub', epub: { result: 'running', jobId: 'j' }, notBefore: 0, queuedAt: 1 })
        manager.states.set('b', { libraryItemId: 'b', status: 'epub', epub: { result: 'queued' }, notBefore: 0, queuedAt: 2 })
        manager.scheduleWake()
        expect(manager.wakeTimer).to.equal(null)
        manager.states.get('a').epub.result = 'done'
        manager.states.get('a').status = 'done'
        manager.scheduleWake()
        expect(manager.wakeTimer).to.not.equal(null)
      } finally {
        clearTimeout(manager.wakeTimer)
        manager.wakeTimer = null
        manager.autoRun = false
        manager.states.clear()
      }
    })

    it('approving without chapters refuses when the chapters were changed by hand after the proposal', async () => {
      speech.late.add('Chapter 2')
      const id = await createItem()
      await addItems([id])
      await runAll()
      expect(stateOf(id)).to.include({ status: 'needs-review' })
      const li = await getItem(id)
      li.media.chapters = li.media.chapters.map((c, i) => (i === 1 ? { ...c, title: 'Edited by hand' } : c))
      li.media.changed('chapters', true)
      await li.media.save()
      let error
      try {
        await manager.approve(id)
      } catch (e) {
        error = e
      }
      expect(error?.status).to.equal(409)
      expect((await getItem(id)).media.chapters[1].title).to.equal('Edited by hand')
      expect(stateOf(id)).to.include({ status: 'needs-review' })
    })

    it("approving the proposal unchanged (as the review editor sends it) counts as the pipeline's chapters", async () => {
      speech.late.add('Chapter 2')
      const id = await createItem()
      await addItems([id])
      await runAll()
      const proposal = await manager.getProposal(id)
      const approved = await manager.approve(
        id,
        proposal.proposedChapters.map((c) => ({ ...c }))
      )
      expect(approved.chapters).to.include({ result: 'approved', edited: false })
      expect(approved.chapters.appliedHash).to.equal(chapterPlan.chaptersHash((await getItem(id)).media.chapters))
      expect(approved.chapters).to.not.have.property('pendingHash')
    })

    it("chapters being applied when the server stopped still count as the pipeline's (pendingHash)", async () => {
      const id = await createItem({ asin: ASIN })
      await setLibrarySettings({ autoEpub: false })
      await addItems([id])
      await runAll()
      const state = stateOf(id)
      expect(state.chapters.result).to.equal('applied')
      expect(state.chapters).to.not.have.property('pendingHash')
      // what a crash between the write and the state save leaves behind
      const hash = state.chapters.appliedHash
      state.chapters = { pendingHash: hash }
      state.status = 'queued'
      state.step = 'chapters'
      await manager.drain()
      expect(stateOf(id).chapters).to.include({ result: 'kept', reason: 'already-correct', current: 'pipeline' })
    })
  })

  describe('guided fix', () => {
    /** Mp3SeekIndexManager stand-in: `needs` files need a repair until end() */
    function fakeSeekIndex({ needs = 2 } = {}) {
      const fake = {
        needs,
        busy: false,
        lastResults: new Map(),
        getStatus: sinon.spy(async () => ({ needsRepairCount: fake.needs, maxDrift: fake.needs ? 43.38 : 0, processing: fake.busy })),
        measure: async () => {},
        getIsLibraryItemQueuedOrProcessing: () => fake.busy,
        startRepair: sinon.spy((userId, li) => {
          fake.busy = true
          fake.itemId = li.id
          return { id: 'task-1' }
        }),
        end({ failed = 0 } = {}) {
          fake.busy = false
          if (!failed) fake.needs = 0
          const files = [...Array(needs)].map((_, i) => ({ filename: `part${i}.mp3`, status: i < failed ? 'failed' : 'repaired' }))
          fake.lastResults.set(fake.itemId, { finishedAt: clock, files, oldTotalDuration: T, newTotalDuration: T + 90, backupId: 'bk-1' })
        }
      }
      apiRouter.mp3SeekIndexManager = fake
      apiRouter.audioMetadataManager = { getIsLibraryItemQueuedOrProcessing: () => false }
      apiRouter.abMergeManager = { getPendingTaskByLibraryItemId: () => null }
      return fake
    }

    it("repairs with the run's consent: starts the task, polls it, then matches and applies the chapters", async () => {
      const seek = fakeSeekIndex()
      const id = await createItem()
      await manager.runItem(await getItem(id), await Database.libraryModel.findByPk(libraryId), { fix: true, repairConsent: true, userId: 'user-1' })
      expect(stateOf(id)).to.include({ trigger: 'fix', force: true, repairConsent: true, userId: 'user-1' })
      await manager.drain()
      expect(seek.startRepair.calledOnce).to.be.true
      expect(seek.startRepair.firstCall.args[0]).to.equal('user-1')
      expect(seek.startRepair.firstCall.args[2]).to.deep.equal({ chapters: 'keep' })
      expect(stateOf(id)).to.include({ status: 'repairing', step: 'repairing', reason: 'repairing the MP3 files' })
      expect(stateOf(id).repair).to.include({ result: 'running', taskId: 'task-1', files: 2, maxDrift: 43.4 })

      clock += manager.timing.repairPollMs
      await manager.drain()
      expect(stateOf(id).status).to.equal('repairing')
      seek.end()
      await runAll()
      const state = stateOf(id)
      expect(state.repair).to.include({ result: 'repaired', oldTotalDuration: T, newTotalDuration: T + 90, backupId: 'bk-1' })
      expect(state.match).to.include({ result: 'matched', minConfidence: 90 })
      expect(state).to.include({ status: 'done', reason: `MP3 seek index repaired (2 files), matched ${ASIN} at 100 %, 5 chapters applied` })
      expect(seek.startRepair.calledOnce).to.be.true
    })

    it('without consent the files are left alone and the chapters stop for an OK; the library setting is consent', async () => {
      const seek = fakeSeekIndex()
      const id = await createItem({ asin: ASIN })
      await addItems([id])
      await runAll()
      expect(stateOf(id).repair).to.deep.equal({ result: 'needs-ok', files: 2, maxDrift: 43.4 })
      expect(stateOf(id).chapters).to.include({ result: 'needs-review', reason: 'needs-seek-index-repair' })
      expect(seek.startRepair.called).to.be.false

      await setLibrarySettings({ autoRepairSeekIndex: true })
      await manager.runItem(await getItem(id), await Database.libraryModel.findByPk(libraryId), {})
      await manager.drain()
      expect(seek.startRepair.calledOnce).to.be.true
    })

    it('a single-file book is not repaired even with consent, and its chapters stop with their own reason', async () => {
      const seek = fakeSeekIndex()
      const id = await createItem({ asin: ASIN })
      await Database.libraryItemModel.update({ isFile: true }, { where: { id } })
      await manager.runItem(await getItem(id), await Database.libraryModel.findByPk(libraryId), { fix: true, repairConsent: true })
      await runAll()
      expect(seek.startRepair.called).to.be.false
      expect(stateOf(id).repair).to.deep.equal({ result: 'unsupported', reason: 'single-file', files: 2, maxDrift: 43.4 })
      expect(stateOf(id).chapters).to.include({ result: 'needs-review', reason: 'seek-index-single-file' })
    })

    it('a dry run says what it would repair; a failed repair fails the run', async () => {
      const seek = fakeSeekIndex()
      await setLibrarySettings({ mode: 'dryRun', autoRepairSeekIndex: true })
      const id = await createItem({ asin: ASIN })
      await addItems([id])
      await runAll()
      expect(seek.startRepair.called).to.be.false
      expect(stateOf(id).repair).to.include({ result: 'would-repair', would: 'would repair 2 MP3 file(s)' })
      expect(stateOf(id).would).to.match(/^would repair 2 MP3 file\(s\); /)

      await setLibrarySettings({ mode: 'on' })
      await manager.runItem(await getItem(id), await Database.libraryModel.findByPk(libraryId), { repairConsent: true })
      await manager.drain()
      seek.end({ failed: 1 })
      await runAll()
      expect(stateOf(id)).to.include({ status: 'failed', reason: 'repair: 1 file(s) failed' })
      expect(stateOf(id).repair.result).to.equal('failed')
    })

    it('a fix run matches at 90 % instead of the library threshold', async () => {
      const library = await Database.libraryModel.findByPk(libraryId)
      const run = async (name, result) => {
        bookFinder.results = [result]
        const id = await createItem({ dir: makeDir(name) })
        await manager.runItem(await getItem(id), library, { fix: true, steps: ['match'] })
        await runAll()
        return stateOf(id)
      }
      // another narrator: 91 %, under the library's 95 %
      expect((await run('n', candidate({ narrator: 'Someone Else' }))).match).to.include({ result: 'matched', confidence: 91, minConfidence: 90 })
      // 4 minutes longer, its chapters too: 89 %, the book in another edition
      bookFinder.chapters = audibleChapters({ runtimeMs: (T + 240) * 1000 })
      expect(await run('d', candidate({ duration: T / 60 + 4 }))).to.include({ status: 'needs-review', reason: 'match: other-edition' })
    })

    it('applies the chapters that passed and keeps the proposal; approving it unchanged applies the rest', async () => {
      speech.late.add('Chapter 2')
      const id = await createItem({ asin: ASIN })
      await addItems([id])
      await runAll()
      const state = stateOf(id)
      expect(state.chapters.partial).to.deep.equal({ applied: 4, flagged: 1 })
      const partial = (await getItem(id)).media.chapters.map((c) => ({ title: c.title, start: c.start, end: c.end }))
      expect(state.chapters.appliedHash).to.equal(chapterPlan.chaptersHash(partial))
      const proposal = await manager.getProposal(id)
      expect(proposal.currentChapters).to.deep.equal(partial)
      expect(partial[2].start).to.equal(proposal.snap.chapters[2].originalStart)
      expect((await manager.listBackups(id))[0]).to.include({ chapters: 4, reason: 'auto-partial' })

      const approved = await manager.approve(id)
      expect(approved.chapters).to.include({ result: 'approved', edited: false })
      expect((await getItem(id)).media.chapters.map((c) => c.start)).to.deep.equal(proposal.proposedChapters.map((c) => c.start))
    })

    it('a sweep queues unprocessed books in the quiet hours, SWEEP_BATCH at a time, and runs their steps only then', async () => {
      const id = await createItem()
      await setLibrarySettings({ nightlySweep: true, sweepStart: '01:00', sweepEnd: '06:00' })
      const at = (h, m = 0) => new Date(2026, 9, 29, h, m).getTime()
      clock = at(12)
      await manager.sweepTick()
      expect(stateOf(id)).to.equal(undefined)
      clock = at(1, 15)
      await manager.sweepTick()
      expect(stateOf(id)).to.include({ trigger: 'sweep', manual: false })
      stateOf(id).queuedAt -= 10 * 60 * 1000
      const more = []
      for (let i = 0; i < AutoPipelineManager.SWEEP_BATCH; i++) more.push(await createItem({ dir: makeDir(`more${i}`) }))
      await manager.sweepTick()
      expect(more.filter((m) => stateOf(m)).length).to.equal(AutoPipelineManager.SWEEP_BATCH - 1)

      clock = at(6, 30)
      await manager.drain()
      expect(stateOf(id)).to.include({ status: 'waiting', step: 'waiting', reason: 'waiting for the quiet hours', notBefore: new Date(2026, 9, 30, 1, 0).getTime() })
      expect(bookFinder.search.called).to.be.false

      clock = new Date(2026, 9, 30, 1, 0).getTime()
      await runAll()
      expect(stateOf(id).status).to.equal('epub')
    })

    it('turning the nightly sweep off takes the books it queued off the queue', async () => {
      const id = await createItem()
      const before = (await setLibrarySettings({ nightlySweep: true })).settings.autoPipeline
      clock = new Date(2026, 9, 29, 1, 15).getTime()
      await manager.sweepTick()
      expect(stateOf(id)).to.include({ trigger: 'sweep' })
      await manager.onLibrarySettingsChanged(await setLibrarySettings({ nightlySweep: false }), before)
      expect(stateOf(id)).to.equal(undefined)
    })
  })
})
