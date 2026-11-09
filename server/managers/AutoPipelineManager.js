const Path = require('path')
const { Op } = require('sequelize')
const EventEmitter = require('events')
const fs = require('../libs/fsExtra')
const cron = require('../libs/nodeCron')
const Logger = require('../Logger')
const Database = require('../Database')
const SocketAuthority = require('../SocketAuthority')
const TaskManager = require('./TaskManager')
const ChapterbotEpubManager = require('./ChapterbotEpubManager')
const chapterbotClient = require('../utils/chapterbotClient')
const chapterbotSpeech = require('../utils/chapterbotSpeech')
const chapterLocate = require('../utils/chapterLocate')
const chapterSpeechCheck = require('../utils/chapterSpeechCheck')
const chapterSnap = require('../utils/chapterSnap')
const chapterSnapRunner = require('../utils/chapterSnapRunner')
const { applyChapters, isValidChapterPayload } = require('../utils/applyChapters')
const { PipelineStore } = require('../utils/autoPipeline/store')
const { normalizeAutoPipelineSettings, isGateOn, effectiveProvider, isAudibleProvider, regionForProvider } = require('../utils/autoPipeline/settings')
const { itemForScoring, pickMatch, scoreCandidate, isOtherBook, fileRegionOf, isBlurbSubtitle, searchTitleFor, searchQueriesFor, isSameBookOtherRuntime, isCloseEdition, storesForLanguage, otherEditionOf, expectedLanguage, REGION_LANGUAGE, MAX_CANDIDATES, KEEP_CANDIDATES, MAX_EXTRA_SEARCHES, MAX_KEYWORD_SEARCHES } = require('../utils/autoPipeline/matchScore')
const chapterPlan = require('../utils/autoPipeline/chapterPlan')
const { pipelineApplicability, isNotApplicable } = require('../utils/autoPipeline/applicability')
const { releaseParts, incompleteAudio, incompleteText } = require('../utils/autoPipeline/audioCompleteness')
const { getItemHealth } = require('../utils/itemHealth')

/**
 * Auto pipeline (fork only): hands-off processing of newly added books.
 *
 * A new book (scan or folder watcher) is queued; one worker takes the books in order and runs, per library settings
 * (library.settings.autoPipeline):
 * 1. waiting: until the library is not being scanned and the files have settled (no change for settleMinutes, the
 *    same fingerprint on two checks a minute apart), so a copy in progress is not processed
 * 2. repairing (planned with the chapters): MP3s whose stored length is off are rewritten with a seek index
 *    (Mp3SeekIndexManager, originals backed up, chapter times kept), only with consent: the run's (repairSeekIndex) or
 *    the library's autoRepairSeekIndex. Without it the chapters step stops for review ("needs your OK").
 * 3. matching: Audible search, scored by utils/autoPipeline/matchScore.js; applied (same as quick match) only at or
 *    above autoMatchMinConfidence (FIX_MIN_CONFIDENCE for a "Fix automatically" run) and when no second edition comes
 *    close. Never when the book already has an ASIN.
 * 4. chapters: Audible chapters (raw or without Audible branding, whichever fits the audio), snapped to silence and
 *    speech checked through chapterbot, applied when every check passes (chapterPlan.evaluatePolicy); otherwise the
 *    chapters that passed are applied and the proposal waits for review of the rest. Chapters a person edited are
 *    never changed without review. Every change is backed up and can be undone.
 * 5. epub: an EPUB from the audio through ChapterbotEpubManager, one pipeline job at a time; the worker does not wait.
 *
 * Gates: ABS_AUTO_PIPELINE=1 on the server (else nothing runs and the feature is not advertised), a per-library mode
 * that defaults to 'off', and 'dryRun', which runs every read step and writes nothing to the item. With nightlySweep on,
 * the never-processed books of a library are queued in its quiet hours, and their steps only run inside them.
 *
 * State is kept in JSON files under MetadataPath/pipeline (utils/autoPipeline/store.js). After a restart, a book whose
 * step was running starts that step again; every step is idempotent.
 */

const STATUSES = Object.freeze(['queued', 'waiting', 'repairing', 'matching', 'chapters', 'epub', 'done', 'needs-review', 'failed', 'skipped'])
const ACTIVE_STATUSES = new Set(['queued', 'waiting', 'repairing', 'matching', 'chapters', 'epub'])
/** a state with one of these statuses was in the middle of a step when the server stopped */
const RUNNING_STEPS = new Set(['repairing', 'matching', 'chapters'])
const STEP_ORDER = Object.freeze(['repair', 'match', 'chapters', 'epub'])
const STEP_STATUS = Object.freeze({ repair: 'repairing', match: 'matching', chapters: 'chapters', epub: 'epub' })
/** chapters results after which the EPUB step may run */
const EPUB_OK_CHAPTERS = new Set(['applied', 'kept', 'approved', 'not-run', 'would-apply'])
const MAX_ATTEMPTS = 3
/** match threshold of a "Fix automatically" run (its scores use the measured MP3 length) */
const FIX_MIN_CONFIDENCE = 90

/** "title author" keyword searches, one per author (the title alone without one) */
function uniqueKeywords(title, authors) {
  if (!title) return []
  const list = authors.length ? authors.map((a) => `${title} ${a}`) : [title]
  return [...new Set(list.map((k) => k.replace(/\s+/g, ' ').trim()))]
}
/** books of a library the nightly sweep keeps waiting in the queue at a time */
const SWEEP_BATCH = 10
/** Snap rounds while each round analyses more (a round only stops at its deadline); a safety cap */
const MAX_SNAP_ROUNDS = 50
const SPEECH_CHUNK = chapterbotSpeech.MAX_VERIFY_STARTS
const MIN = 60 * 1000
/** Cached GET /api/libraries/:id/needs-work responses (ApiCacheManager keys hold the URL without /api) */
const NEEDS_WORK_URL_RE = /^\/libraries\/[^/]+\/needs-work/

const DEFAULT_TIMING = Object.freeze({
  /** the two fingerprint checks of the waiting step are this far apart */
  settleCheckMs: MIN,
  /** retry when the library is being scanned */
  libraryBusyMs: 15 * 1000,
  /** retry when no chapter snap slot is free */
  snapBusyMs: MIN,
  snapDeadlineMs: 30 * MIN,
  speechChunkDeadlineMs: 10 * MIN,
  /** chapterbot busy during the speech check: wait this long before try n (up to 6 tries) */
  speechBackoffMs: [2 * MIN, 5 * MIN, 10 * MIN, 10 * MIN, 10 * MIN],
  /** chapterbot busy when starting an EPUB */
  epubBackoffMs: [2 * MIN, 5 * MIN, 10 * MIN, 10 * MIN, 10 * MIN, 30 * MIN],
  /** an unexpected error: retry the step after this */
  errorRetryMs: 5 * MIN,
  /** check on a running seek index repair (or an item busy with another task) this often */
  repairPollMs: 15 * 1000
})

/**
 * Thrown inside a step when a write must not happen any more (the item was dismissed, or the library mode was turned
 * to off or dry run while the step ran). process() runs the step again, which then follows the current mode.
 */
class StepSuperseded extends Error {
  constructor(why) {
    super(`step superseded: ${why}`)
    this.name = 'StepSuperseded'
    this.why = why
  }
}

class PipelineError extends Error {
  constructor(status, message) {
    super(message)
    this.name = 'PipelineError'
    this.status = status
  }
}

function clone(value) {
  return value === undefined ? undefined : JSON.parse(JSON.stringify(value))
}

function plainChapters(chapters) {
  return (chapters || []).map((c) => ({ title: c.title, start: c.start, end: c.end }))
}

function minutesOf(hhmm) {
  const [h, m] = hhmm.split(':').map(Number)
  return h * 60 + m
}

/**
 * Whether `date` (server local time) is inside the quiet hours [sweepStart, sweepEnd); an end before the start
 * crosses midnight.
 */
function inSweepWindow(settings, date) {
  const t = date.getHours() * 60 + date.getMinutes()
  const start = minutesOf(settings.sweepStart)
  const end = minutesOf(settings.sweepEnd)
  return start <= end ? t >= start && t < end : t >= start || t < end
}

/** ms from `date` to the next start of the quiet hours */
function msToSweepStart(settings, date) {
  const start = minutesOf(settings.sweepStart)
  const next = new Date(date)
  next.setHours(Math.floor(start / 60), start % 60, 0, 0)
  if (next <= date) next.setDate(next.getDate() + 1)
  return next - date
}

class AutoPipelineManager extends EventEmitter {
  constructor() {
    super()
    /** @type {Map<string, Object>} libraryItemId -> state */
    this.states = new Map()
    /** @type {PipelineStore|null} */
    this.store = null
    this.apiRouter = null
    this.gate = isGateOn()
    this.initialized = false
    this.now = Date.now
    this.timing = { ...DEFAULT_TIMING }
    // test instances only: a short speech chunk deadline shows that running out of time never ends the speech check
    const chunkMs = Number(process.env.ABS_PIPELINE_SPEECH_CHUNK_MS)
    if (Number.isFinite(chunkMs) && chunkMs >= 5000) this.timing.speechChunkDeadlineMs = chunkMs
    /** worker */
    this.running = false
    this.rerun = false
    /** @type {string|null} item the worker is on */
    this.current = null
    this.wakeTimer = null
    /** turned off by tests, which drive the worker with drain(): no background runs, no wake-up timers */
    this.autoRun = true
    this.loopPromise = null
    this.onEpubEnded = this.onEpubEnded.bind(this)
    /** nightly sweep: the cron job */
    this.sweepTask = null

    // seams (tests replace these)
    this.bookFinder = null
    this.scanner = null
    this.libraryScanner = null
    this.epubManager = ChapterbotEpubManager
    this.snapRunner = chapterSnapRunner
    this.speechClient = chapterbotClient
    /** @type {Function|undefined} silence detector for runSnap (undefined: ffmpeg) */
    this.detect = undefined
    this.stat = (path) => fs.stat(path)
    this.readdir = (path) => fs.readdir(path, { withFileTypes: true })
    /** MP3 seek index status (Mp3SeekIndexManager.getStatus), or null when that manager is not there */
    this.seekIndexStatus = (libraryItem) => this.apiRouter?.mp3SeekIndexManager?.getStatus(libraryItem) ?? null
    this.measureSeekIndex = (libraryItem) => this.apiRouter?.mp3SeekIndexManager?.measure(libraryItem) ?? null
    this.scannerChapters = (title, audioFiles) => require('../scanner/AudioFileScanner').getBookChaptersFromAudioFiles(title, audioFiles, { addLog: () => {} })
  }

  /**
   * What the scanner would make of the audio files (embedded chapters, or one per file); [] when that fails.
   */
  getScannerChapters(title, audioFiles) {
    if (!audioFiles?.length) return []
    try {
      return this.scannerChapters(title, audioFiles) || []
    } catch (error) {
      Logger.warn(`[AutoPipeline] Could not rebuild the scanner chapters of "${title}": ${error.message}`)
      return []
    }
  }

  getBookFinder() {
    return this.bookFinder || require('../finders/BookFinder')
  }

  getScanner() {
    return this.scanner || require('../scanner/Scanner')
  }

  getLibraryScanner() {
    return this.libraryScanner || require('../scanner/LibraryScanner')
  }

  /** Whether the pipeline runs on this server (ABS_AUTO_PIPELINE=1 and initialised) */
  get enabled() {
    return this.gate && this.initialized
  }

  /**
   * @param {import('../routers/ApiRouter')} apiRouter
   * @param {{root?: string, gate?: boolean}} [opts]
   */
  async init(apiRouter, { root, gate } = {}) {
    this.apiRouter = apiRouter
    if (gate !== undefined) this.gate = gate
    if (!this.gate) {
      Logger.debug('[AutoPipeline] Off (start the server with ABS_AUTO_PIPELINE=1 to turn it on)')
      return
    }
    this.store = new PipelineStore(root || Path.join(global.MetadataPath, 'pipeline'))
    const states = await this.store.loadAll()
    const ids = states.map((s) => s.libraryItemId)
    const existing = new Set(ids.length ? (await Database.libraryItemModel.findAll({ where: { id: ids }, attributes: ['id'] })).map((li) => li.id) : [])
    for (const state of states) {
      if (!existing.has(state.libraryItemId)) {
        Logger.info(`[AutoPipeline] Removing the state of "${state.title}": the library item no longer exists`)
        await this.store.removeItem(state.libraryItemId, { all: true }).catch(() => {})
        continue
      }
      this.resumeState(state)
      this.states.set(state.libraryItemId, state)
    }
    this.epubManager.removeListener('ended', this.onEpubEnded)
    this.epubManager.on('ended', this.onEpubEnded)
    this.initialized = true
    if (this.autoRun) this.sweepTask = cron.schedule('*/15 * * * *', () => this.sweepTick().catch((error) => Logger.error('[AutoPipeline] Nightly sweep failed', error)))

    // EPUB jobs that ended while the server was down (or could not be adopted)
    for (const state of this.states.values()) {
      if (state.status === 'epub' && state.epub?.result === 'running') {
        const job = this.epubManager.getRecord(state.libraryItemId)
        if (!job || job.jobId !== state.epub.jobId) await this.finish(state, 'failed', 'EPUB job was lost in a server restart')
        else if (!ChapterbotEpubManager.ACTIVE.has(job.status)) await this.onEpubEnded(this.epubManager.toJSON(job))
      }
    }
    Logger.info(`[AutoPipeline] On: ${this.states.size} item(s) in the pipeline state`)
    this.kick()
  }

  /**
   * A step that was running when the server stopped starts again from its beginning.
   *
   * @param {Object} state
   */
  resumeState(state) {
    if (RUNNING_STEPS.has(state.status)) {
      state.status = 'queued'
      state.reason = 'resumed after a restart'
    }
    if (state.status === 'epub' && state.epub?.result === 'starting') state.epub.result = 'queued'
  }

  /**
   * Stop the worker and forget everything (tests).
   */
  async reset() {
    clearTimeout(this.wakeTimer)
    this.wakeTimer = null
    this.sweepTask?.stop()
    this.sweepTask = null
    if (this.loopPromise) await this.loopPromise.catch(() => {})
    this.states.clear()
    this.store = null
    this.initialized = false
    this.running = false
    this.rerun = false
    this.current = null
    this.epubManager.removeListener('ended', this.onEpubEnded)
  }

  //
  // State helpers
  //

  /**
   * @param {Object} state
   * @returns {Promise<void>}
   */
  async save(state) {
    state.updatedAt = this.now()
    if (this.states.get(state.libraryItemId) !== state) return // dismissed meanwhile
    try {
      await this.store.saveState(state)
    } catch (error) {
      Logger.error(`[AutoPipeline] Saving the state of "${state.title}" failed`, error)
    }
    this.emitState(state)
  }

  emitState(state) {
    const payload = this.toJSON(state)
    // The library's needs-work list reads the state, which is kept outside the database the API cache watches
    this.apiRouter?.apiCacheManager?.clearByUrlPattern(NEEDS_WORK_URL_RE)
    SocketAuthority.emitter('pipeline_item_updated', payload, (user) => !!user.canUpdate && typeof user.checkCanAccessLibrary === 'function' && user.checkCanAccessLibrary(state.libraryId))
    this.emit('updated', payload)
  }

  toJSON(state) {
    const { waitCheck, ...rest } = state
    return clone(rest)
  }

  log(state, step, text) {
    Logger.info(`[AutoPipeline] ${step} "${state.title}" (${state.libraryItemId})${state.dryRun ? ' [dry run]' : ''}: ${text}`)
  }

  queued(state, step, reason = null, delayMs = 0) {
    state.status = step === 'epub' ? 'epub' : step === 'waiting' ? 'waiting' : 'queued'
    state.step = step
    state.reason = reason
    state.notBefore = delayMs ? this.now() + delayMs : 0
  }

  async finish(state, status, reason) {
    state.status = status
    state.step = null
    state.reason = reason
    state.notBefore = 0
    state.finishedAt = this.now()
    if (state.dryRun) state.would = this.wouldText(state)
    this.log(state, 'result', `${status}${reason ? ` - ${reason}` : ''}`)
    await this.save(state)
  }

  wouldText(state) {
    const parts = []
    if (state.repair?.would) parts.push(state.repair.would)
    if (state.match?.would) parts.push(state.match.would)
    if (state.chapters?.would) parts.push(state.chapters.would)
    if (state.epub?.would) parts.push(state.epub.would)
    if (state.status === 'needs-review' && !parts.some((p) => p.includes('review'))) parts.push(`would need review: ${state.reason}`)
    return parts.join('; ') || null
  }

  /**
   * The steps a state runs: the explicit list of a manual run, otherwise the library's toggles. The repair comes with
   * the chapters: it puts right the timeline they are snapped to.
   *
   * @param {Object} state
   * @param {Object} settings
   * @returns {string[]}
   */
  plannedSteps(state, settings) {
    const explicit = Array.isArray(state.steps) && state.steps.length
    const on = (s) => (explicit ? state.steps.includes(s) : s === 'match' ? settings.autoMatch : s === 'chapters' ? settings.autoChapters : settings.autoEpub)
    return STEP_ORDER.filter((s) => on(s === 'repair' ? 'chapters' : s))
  }

  nextStep(state, settings, after) {
    const planned = this.plannedSteps(state, settings)
    const from = after ? STEP_ORDER.indexOf(after) + 1 : 0
    return STEP_ORDER.slice(from).find((s) => planned.includes(s)) || null
  }

  /**
   * Move on to the step after `after`, or finish.
   */
  async advance(state, settings, after) {
    const next = this.nextStep(state, settings, after)
    if (!next) return this.finish(state, 'done', this.doneReason(state))
    if (next === 'epub') {
      const chaptersResult = state.chapters?.result || 'not-run'
      if (!EPUB_OK_CHAPTERS.has(chaptersResult)) return this.finish(state, 'done', this.doneReason(state))
      state.epub = { result: 'queued' }
      this.queued(state, 'epub', 'waiting for the EPUB lane')
    } else {
      this.queued(state, STEP_STATUS[next])
    }
    await this.save(state)
  }

  doneReason(state) {
    const parts = []
    if (state.repair?.result === 'repaired') parts.push(`MP3 seek index repaired (${state.repair.files} files)`)
    const m = state.match
    if (m?.result === 'matched') parts.push(`matched ${m.asin} at ${m.confidence} %`)
    else if (m?.result === 'existing-asin') parts.push(`ASIN ${m.asin} kept`)
    else if (m?.result === 'skipped') parts.push(`match skipped: ${m.reason}`)
    const c = state.chapters
    if (c?.result === 'applied') parts.push(`${c.count} chapters applied`)
    else if (c?.result === 'would-apply') parts.push(`would apply ${c.count} chapters`)
    else if (c?.result === 'approved') parts.push(`${c.count} chapters approved`)
    else if (c?.result === 'kept') parts.push(`chapters kept: ${c.reason}`)
    else if (c?.result === 'rejected') parts.push('chapters proposal rejected')
    else if (c?.result === 'skipped') parts.push(`chapters skipped: ${c.reason}`)
    const e = state.epub
    if (e?.result === 'done') parts.push(`EPUB "${e.fileName}"`)
    else if (e?.result === 'skipped') parts.push(`EPUB skipped: ${e.reason}`)
    if (state.dryRun) return parts.length ? `dry run: ${parts.join(', ')}` : 'dry run'
    return parts.join(', ') || null
  }

  //
  // Queueing
  //

  /**
   * New items from a library scan or the folder watcher. Only records them as queued.
   *
   * @param {import('../models/Library')} library
   * @param {string[]} libraryItemIds
   */
  async onItemsAdded(library, libraryItemIds) {
    if (!this.enabled || !library || library.mediaType !== 'book') return
    const settings = normalizeAutoPipelineSettings(library.settings?.autoPipeline)
    if (settings.mode === 'off') return
    if (!library.lastScan) {
      // the first scan of a library finds a whole collection, not newly added books ("Run on unprocessed" does that on purpose)
      Logger.info(`[AutoPipeline] Not queueing ${libraryItemIds.length} item(s) from the first scan of library "${library.name}"`)
      return
    }
    const fresh = libraryItemIds.filter((id) => !this.states.has(id))
    const items = !fresh.length
      ? []
      : await Database.libraryItemModel.findAll({
          where: { id: fresh },
          attributes: ['id', 'title', 'isMissing', 'mediaType', 'libraryFiles'],
          include: { model: Database.bookModel, attributes: ['id', 'audioFiles', 'ebookFile'] }
        })
    // an ebook-only book has nothing for the pipeline (no audio): it is not queued, so it never shows as skipped
    const skip = new Set(items.filter((li) => this.notApplicable(li)).map((li) => li.id))
    for (const id of fresh) {
      if (skip.has(id) || this.states.has(id)) continue
      await this.createState(id, library, settings, { trigger: 'scan' })
    }
    this.kick()
  }

  /**
   * The pipeline has nothing to do for the item by design (an ebook-only book): library runs and scans do not queue it.
   * A manual run of the item still records why it was skipped.
   *
   * @param {import('../models/LibraryItem')} libraryItem - with `media` (audioFiles, ebookFile) and `libraryFiles`
   */
  notApplicable(libraryItem) {
    if (!libraryItem?.media) return false
    return isNotApplicable(pipelineApplicability(libraryItem)?.code)
  }

  async createState(libraryItemId, library, settings, { trigger, steps = null, force = false, manual = false, title = null, userId = null, repairConsent = false }) {
    let itemTitle = title
    if (!itemTitle) {
      const li = await Database.libraryItemModel.findByPk(libraryItemId, { attributes: ['id', 'title'] })
      itemTitle = li?.title || libraryItemId
    }
    const now = this.now()
    const state = {
      libraryItemId,
      libraryId: library.id,
      title: itemTitle,
      status: 'queued',
      step: 'waiting',
      reason: null,
      dryRun: settings.mode === 'dryRun',
      would: null,
      trigger,
      manual,
      steps,
      force,
      userId,
      repairConsent,
      queuedAt: now,
      updatedAt: now,
      finishedAt: null,
      attempts: 0,
      notBefore: 0,
      fingerprint: null,
      waitCheck: null,
      repair: null,
      match: null,
      chapters: null,
      epub: null
    }
    this.states.set(libraryItemId, state)
    this.log(state, 'queued', trigger)
    await this.save(state)
    return state
  }

  /**
   * Manual run of one item (works while the library mode is off, as long as the server gate is on).
   *
   * @param {import('../models/LibraryItem')} libraryItem
   * @param {import('../models/Library')} library
   * @param {{steps?: string[], force?: boolean, fix?: boolean, repairConsent?: boolean, userId?: string|null}} [opts]
   *   fix: "Fix automatically" (match and chapters unless steps says otherwise, force, FIX_MIN_CONFIDENCE);
   *   repairConsent: MP3s that need it may be rewritten in this run (seek index repair)
   * @returns {Promise<Object>} state
   * @throws {PipelineError}
   */
  async runItem(libraryItem, library, { steps = null, force = false, fix = false, repairConsent = false, userId = null } = {}) {
    this.assertEnabled()
    if (!libraryItem.isBook || library.mediaType !== 'book') throw new PipelineError(400, 'The auto pipeline only processes books')
    if (this.current === libraryItem.id) throw new PipelineError(409, 'The item is being processed right now')
    const existing = this.states.get(libraryItem.id)
    if (existing?.status === 'epub' && existing.epub?.result === 'running') throw new PipelineError(409, 'The item has an EPUB job running')
    const settings = normalizeAutoPipelineSettings(library.settings?.autoPipeline)
    if (existing) {
      this.states.delete(libraryItem.id)
      await this.store.removeProposal(libraryItem.id).catch(() => {})
      await this.store.removeAnalysis(libraryItem.id).catch(() => {})
    }
    const state = await this.createState(libraryItem.id, library, settings, {
      trigger: fix ? 'fix' : 'manual',
      steps: fix && !steps ? ['match', 'chapters'] : steps,
      force: !!force || fix,
      manual: true,
      title: libraryItem.media?.title || libraryItem.title,
      userId,
      repairConsent
    })
    // a pipeline-applied chapter list stays recognisable across runs
    const appliedHash = existing?.chapters?.appliedHash || existing?.chapters?.pendingHash
    if (appliedHash) state.chapters = { appliedHash }
    this.kick()
    return this.toJSON(state)
  }

  /**
   * Manual run over a library.
   *
   * @param {import('../models/Library')} library
   * @param {'unprocessed'|'all'} scope
   * @param {{trigger?: 'manual'|'sweep', limit?: number, libraryItemIds?: string[]}} [opts] - sweep: queued by the nightly
   *   sweep, which stops when the library is turned off and runs only in the quiet hours; limit: queue at most this
   *   many; libraryItemIds: only these books
   * @returns {Promise<{queued: number}>}
   */
  async runLibrary(library, scope, { trigger = 'manual', limit = Infinity, libraryItemIds = null } = {}) {
    this.assertEnabled()
    if (library.mediaType !== 'book') throw new PipelineError(400, 'The auto pipeline only processes books')
    const where = { libraryId: library.id, mediaType: 'book', ...(libraryItemIds && { id: libraryItemIds }) }
    const items = (
      await Database.libraryItemModel.findAll({
        where,
        attributes: ['id', 'title', 'isMissing', 'mediaType', 'libraryFiles'],
        include: { model: Database.bookModel, attributes: ['id', 'audioFiles', 'ebookFile'] }
      })
    ).filter((li) => !li.isMissing && !this.notApplicable(li))
    let queued = 0
    for (const li of items) {
      if (queued >= limit) break
      const existing = this.states.get(li.id)
      // books the pipeline stopped because the library was turned off count as unprocessed
      if (scope === 'unprocessed' && existing && existing.stopped !== 'mode-off') continue
      if (this.current === li.id || (existing?.status === 'epub' && existing.epub?.result === 'running')) continue
      const settings = normalizeAutoPipelineSettings(library.settings?.autoPipeline)
      if (existing) {
        this.states.delete(li.id)
        await this.store.removeProposal(li.id).catch(() => {})
        await this.store.removeAnalysis(li.id).catch(() => {})
      }
      const state = await this.createState(li.id, library, settings, { trigger, manual: trigger !== 'sweep', title: li.title })
      const appliedHash = existing?.chapters?.appliedHash || existing?.chapters?.pendingHash
      if (appliedHash) state.chapters = { appliedHash }
      queued++
    }
    this.kick()
    return { queued }
  }

  /**
   * Remove an item from the queue, or dismiss its result. A running EPUB job is not cancelled.
   *
   * While the worker is on the item this cancels the run: the state goes at once, the running sidecar request is
   * aborted, and the step stops at its next safe point (between snap rounds, speech chunks and recheck batches, and
   * before any write: applyProposal re-checks the state inside the library lock), so nothing is written after the
   * cancel and the chapters stay as they are. Chapters an earlier step already applied keep their backup ("Undo
   * chapters"). Not during an MP3 repair, which cannot stop halfway through a file.
   *
   * @param {string} libraryItemId
   * @returns {Promise<boolean>} false when the item has no state
   * @throws {PipelineError} 409 while an MP3 repair runs
   */
  async dismiss(libraryItemId) {
    this.assertEnabled()
    const state = this.states.get(libraryItemId)
    if (!state) return false
    const running = this.current === libraryItemId
    if (running && state.step === 'repairing') throw new PipelineError(409, 'An MP3 repair is running for this item; it cannot be stopped halfway, cancel when it is done')
    this.states.delete(libraryItemId)
    if (running) {
      state.cancelled = true
      this.runAbort?.abort()
    }
    await this.store.removeItem(libraryItemId)
    this.log(state, running ? 'cancelled' : 'dismissed', state.status)
    SocketAuthority.emitter('pipeline_item_updated', { libraryItemId, libraryId: state.libraryId, status: 'dismissed' }, (user) => !!user.canUpdate && typeof user.checkCanAccessLibrary === 'function' && user.checkCanAccessLibrary(state.libraryId))
    return true
  }

  /**
   * Library settings changed. From dry run to on clears the dry-run results of the library. To off, the books still
   * waiting in the queue are stopped (manual runs go on); to dry run, they continue as a dry run. The item being
   * processed follows at its next step and never writes after the change (see writeBlocked). EPUB jobs already
   * running are not cancelled. Turning the nightly sweep off takes the books it queued off the queue.
   *
   * @param {import('../models/Library')} library
   * @param {Object|null} previous - autoPipeline settings before the change
   */
  async onLibrarySettingsChanged(library, previous) {
    if (!this.enabled) return
    const next = normalizeAutoPipelineSettings(library.settings?.autoPipeline)
    const prev = normalizeAutoPipelineSettings(previous)
    if (prev.mode === 'dryRun' && next.mode === 'on') {
      for (const state of [...this.states.values()]) {
        if (state.libraryId !== library.id || !state.dryRun || this.current === state.libraryItemId) continue
        await this.dismiss(state.libraryItemId)
      }
    } else if (next.mode !== prev.mode && next.mode !== 'on') {
      for (const state of [...this.states.values()]) {
        if (state.libraryId !== library.id || this.current === state.libraryItemId || !this.isWaitingToRun(state)) continue
        await this.followMode(state, next)
      }
    }
    if (prev.nightlySweep && !next.nightlySweep) {
      for (const state of [...this.states.values()]) {
        if (state.libraryId !== library.id || state.trigger !== 'sweep' || this.current === state.libraryItemId || !this.isWaitingToRun(state)) continue
        await this.dismiss(state.libraryItemId)
      }
    }
    if (prev.sweepStart !== next.sweepStart || prev.sweepEnd !== next.sweepEnd) {
      // books waiting for the old quiet hours (EPUBs, sweep runs) look at the new ones now
      for (const state of this.states.values()) {
        if (state.libraryId !== library.id || !this.isWaitingToRun(state) || (state.step !== 'epub' && state.trigger !== 'sweep')) continue
        state.notBefore = 0
      }
    }
    this.kick()
  }

  /** queued, waiting, polling a seek index repair, or an EPUB step waiting for its lane */
  isWaitingToRun(state) {
    return state.status === 'queued' || state.status === 'waiting' || state.status === 'repairing' || (state.status === 'epub' && state.epub?.result === 'queued')
  }

  /**
   * Every 15 minutes inside its quiet hours, a library with the nightly sweep on tops its queue up to SWEEP_BATCH
   * never-processed books waiting, so the backlog goes through a few at a time and the queue stays short.
   */
  async sweepTick() {
    if (!this.enabled) return
    const now = new Date(this.now())
    for (const library of await Database.libraryModel.findAll({ where: { mediaType: 'book' } })) {
      const settings = normalizeAutoPipelineSettings(library.settings?.autoPipeline)
      if (!settings.nightlySweep || settings.mode === 'off' || !inSweepWindow(settings, now)) continue
      const waiting = [...this.states.values()].filter((s) => s.libraryId === library.id && s.trigger === 'sweep' && this.isWaitingToRun(s)).length
      if (waiting >= SWEEP_BATCH) continue
      const { queued } = await this.runLibrary(library, 'unprocessed', { trigger: 'sweep', limit: SWEEP_BATCH - waiting })
      if (queued) Logger.info(`[AutoPipeline] Nightly sweep of library "${library.name}": ${queued} book(s) queued`)
    }
  }

  /**
   * A book the nightly sweep queued runs its steps only in the library's quiet hours; outside them it waits for the
   * next start.
   *
   * @param {Object} state
   * @returns {Promise<boolean>} true when the state was put back to wait
   */
  async deferToQuietHours(state) {
    const library = await Database.libraryModel.findByPk(state.libraryId)
    const settings = normalizeAutoPipelineSettings(library?.settings?.autoPipeline)
    const now = new Date(this.now())
    if (inSweepWindow(settings, now)) return false
    this.queued(state, state.step || 'waiting', 'waiting for the quiet hours', msToSweepStart(settings, now))
    await this.save(state)
    return true
  }

  /**
   * Bring an unfinished state in line with the library mode: off stops it (unless a person started it), dry run
   * makes the rest of it a dry run.
   *
   * @param {Object} state
   * @param {Object} settings - normalized autoPipeline settings
   * @returns {Promise<boolean>} false when the state was stopped
   */
  async followMode(state, settings) {
    if (settings.mode === 'off' && !state.manual) {
      state.stopped = 'mode-off'
      if (state.status === 'epub') state.epub = { ...(state.epub || {}), result: 'skipped', reason: 'mode-off' }
      await this.finish(state, 'skipped', 'automatic processing was turned off for the library')
      return false
    }
    if (settings.mode === 'dryRun' && !state.dryRun) {
      state.dryRun = true
      this.log(state, 'mode', 'the library was switched to dry run: nothing more is written')
      await this.save(state)
    }
    return true
  }

  /**
   * Checked inside the library lock right before the pipeline writes to an item on its own (match, chapters).
   *
   * @param {Object} state
   * @returns {Promise<string|null>} why the write must not happen, or null
   */
  async writeBlocked(state) {
    if (this.states.get(state.libraryItemId) !== state) return 'dismissed'
    if (state.dryRun) return 'dry-run'
    const library = await Database.libraryModel.findByPk(state.libraryId)
    const mode = normalizeAutoPipelineSettings(library?.settings?.autoPipeline).mode
    if (mode === 'dryRun') return 'mode-dryRun'
    if (mode === 'off' && !state.manual) return 'mode-off'
    return null
  }

  assertEnabled() {
    if (!this.enabled) throw new PipelineError(404, 'The auto pipeline is not enabled on this server (ABS_AUTO_PIPELINE=1)')
  }

  //
  // Queries
  //

  getState(libraryItemId) {
    const state = this.states.get(libraryItemId)
    return state ? this.toJSON(state) : null
  }

  /**
   * @param {import('../models/Library')} library
   * @param {string|null} [status] - filter
   */
  getLibrarySummary(library, status = null) {
    const settings = normalizeAutoPipelineSettings(library.settings?.autoPipeline)
    const all = [...this.states.values()].filter((s) => s.libraryId === library.id)
    const counts = Object.fromEntries(STATUSES.map((s) => [s, 0]))
    for (const s of all) counts[s.status] = (counts[s.status] || 0) + 1
    const items = all
      .filter((s) => !status || s.status === status)
      .sort((a, b) => a.queuedAt - b.queuedAt)
      .map((s) => this.toJSON(s))
    const current = this.current ? this.states.get(this.current) : null
    return {
      mode: settings.mode,
      gate: this.gate,
      worker: { busy: this.running && !!this.current, current: current && current.libraryId === library.id ? this.toJSON(current) : null },
      counts,
      items
    }
  }

  /**
   * The library's books the user can access whose health (utils/itemHealth.js) has an issue other than unverified
   * chapters: GET /api/libraries/:id/needs-work and the needs-work scope of a library run. One query, nothing is
   * measured.
   *
   * @param {import('../models/Library')} library - book library
   * @param {import('../models/User')} user
   * @returns {Promise<{libraryItemId: string, title: string, issues: string[], next: string|null, duration: Object, match: Object, chapters: Object}[]>}
   */
  async findNeedsWork(library, user) {
    const libraryItems = await Database.libraryItemModel.findAll({
      where: { libraryId: library.id, mediaType: 'book', isMissing: { [Op.not]: true } },
      attributes: ['id', 'libraryId', 'mediaType', 'isFile'],
      include: { model: Database.bookModel, attributes: ['id', 'title', 'duration', 'asin', 'chapters', 'audioFiles', 'explicit', 'tags'] }
    })
    const items = []
    for (const libraryItem of libraryItems) {
      if (!user.checkCanAccessLibraryItem(libraryItem)) continue
      const media = libraryItem.media
      const { issues, next, duration, match, chapters } = getItemHealth({
        libraryItem,
        pipelineState: this.getState(libraryItem.id),
        scannerChapters: this.getScannerChapters(media.title, media.includedAudioFiles),
        processing: false,
        autoFix: null
      })
      // a spot check waits in the review list (Processing): not work for a library run, which would only analyse the
      // book again and stop at the same spot check
      const relevant = issues.filter((issue) => issue !== 'chapters-unverified' && issue !== 'chapters-spot-check')
      if (relevant.length) items.push({ libraryItemId: libraryItem.id, title: media.title, issues: relevant, next, duration, match, chapters })
    }
    return items
  }

  async getProposal(libraryItemId) {
    this.assertEnabled()
    const proposal = await this.store.readProposal(libraryItemId)
    return proposal || null
  }

  //
  // Worker
  //

  kick() {
    if (!this.enabled || !this.autoRun) return
    if (this.running) {
      this.rerun = true
      return
    }
    this.loopPromise = this.loop()
  }

  /**
   * Process every item that can run now (tests call it directly).
   *
   * @returns {Promise<void>}
   */
  async drain() {
    if (this.running) {
      this.rerun = true
      await this.loopPromise
      if (this.running) return this.drain()
      return
    }
    this.loopPromise = this.loop()
    await this.loopPromise
  }

  async loop() {
    this.running = true
    clearTimeout(this.wakeTimer)
    this.wakeTimer = null
    try {
      while (this.enabled) {
        this.rerun = false
        const state = this.pickNext()
        if (!state) {
          if (this.rerun) continue
          break
        }
        await this.process(state)
      }
    } catch (error) {
      Logger.error('[AutoPipeline] Worker failed', error)
    } finally {
      this.running = false
      this.current = null
      this.scheduleWake()
    }
  }

  get epubLaneBusy() {
    for (const s of this.states.values()) if (s.status === 'epub' && (s.epub?.result === 'running' || s.epub?.result === 'starting')) return true
    return false
  }

  /**
   * The next state to run: FIFO by queuedAt, respecting notBefore; EPUB steps only while the EPUB lane is free.
   */
  pickNext() {
    const now = this.now()
    const laneBusy = this.epubLaneBusy
    let best = null
    for (const s of this.states.values()) {
      if (s.notBefore && s.notBefore > now) continue
      const runnable = s.status === 'queued' || s.status === 'waiting' || s.status === 'repairing' || (s.status === 'epub' && s.epub?.result === 'queued' && !laneBusy)
      if (!runnable) continue
      if (!best || s.queuedAt < best.queuedAt) best = s
    }
    return best
  }

  scheduleWake() {
    if (!this.enabled || !this.autoRun) return
    const now = this.now()
    const laneBusy = this.epubLaneBusy
    let next = null
    for (const s of this.states.values()) {
      if (!this.isWaitingToRun(s)) continue
      // an EPUB step waiting for the lane: onEpubEnded kicks the worker when the lane is free
      if (s.status === 'epub' && laneBusy) continue
      const at = s.notBefore || now
      if (next === null || at < next) next = at
    }
    if (next === null) return
    clearTimeout(this.wakeTimer)
    this.wakeTimer = setTimeout(() => this.kick(), Math.max(1000, next - now))
    if (this.wakeTimer.unref) this.wakeTimer.unref()
  }

  /**
   * Run the state's current step once.
   *
   * @param {Object} state
   */
  async process(state) {
    const id = state.libraryItemId
    if (state.trigger === 'sweep' && (await this.deferToQuietHours(state))) return
    this.current = id
    // aborted by a cancel (dismiss while the worker is on the item): sidecar requests and the snap stop early
    this.runAbort = new AbortController()
    const step = state.step || 'waiting'
    state.status = step === 'epub' ? 'epub' : step
    state.reason = null
    await this.save(state)

    let task = null
    if (step !== 'waiting') {
      task = TaskManager.createAndAddTask('auto-pipeline', { text: `Auto pipeline: ${step} - ${state.title}` }, null, false, { libraryItemId: id, libraryId: state.libraryId, step })
    }
    try {
      const libraryItem = await Database.libraryItemModel.getExpandedById(id)
      if (!libraryItem?.media) {
        this.states.delete(id)
        await this.store.removeItem(id, { all: true }).catch(() => {})
        Logger.info(`[AutoPipeline] "${state.title}" no longer exists, removed from the pipeline`)
        return
      }
      const library = await Database.libraryModel.findByPk(state.libraryId)
      if (!library) {
        this.states.delete(id)
        await this.store.removeItem(id, { all: true }).catch(() => {})
        return
      }
      const settings = normalizeAutoPipelineSettings(library.settings?.autoPipeline)
      state.title = libraryItem.media.title || state.title
      if (!(await this.followMode(state, settings))) return

      if (step === 'waiting') await this.stepWaiting(state, libraryItem, library, settings)
      else if (step === 'repairing') await this.stepRepair(state, libraryItem, library, settings)
      else if (step === 'matching') await this.stepMatching(state, libraryItem, library, settings)
      else if (step === 'chapters') await this.stepChapters(state, libraryItem, library, settings)
      else if (step === 'epub') await this.stepEpub(state, libraryItem, library, settings)
      else await this.finish(state, 'failed', `unknown step ${step}`)
      // the step ran without an error: errors are counted per run of a step
      state.attempts = 0
    } catch (error) {
      if (this.states.get(id) !== state) return
      if (error instanceof StepSuperseded) {
        // not an error: the next run of the step follows the current mode
        this.log(state, step, `nothing written: ${error.why}`)
        this.queued(state, step, 'the library settings changed, running the step again')
        await this.save(state)
        return
      }
      state.attempts = (state.attempts || 0) + 1
      Logger.error(`[AutoPipeline] Step ${step} of "${state.title}" failed (attempt ${state.attempts})`, error)
      if (state.attempts >= MAX_ATTEMPTS) await this.finish(state, 'failed', `${step}: ${String(error?.message || error).slice(0, 200)}`)
      else {
        this.queued(state, step, `retrying after an error: ${String(error?.message || error).slice(0, 200)}`, this.timing.errorRetryMs)
        await this.save(state)
      }
    } finally {
      if (task) {
        task.setFinished()
        TaskManager.taskFinished(task)
      }
      this.current = null
      this.runAbort = null
      // cancelled: a file the step wrote before it reached a safe point goes too (the backups stay)
      if (state.cancelled) await this.store.removeItem(id).catch(() => {})
    }
  }

  /**
   * Safe point of a running step: stop when the run was cancelled (dismissed while running).
   *
   * @param {Object} state
   * @throws {StepSuperseded}
   */
  throwIfCancelled(state) {
    if (state.cancelled || this.states.get(state.libraryItemId) !== state) throw new StepSuperseded('cancelled')
  }

  //
  // Step 1: waiting
  //

  /**
   * Files of the item folder on disk: the newest mtime and a size/mtime signature.
   *
   * @param {import('../models/LibraryItem')} libraryItem
   * @returns {Promise<{maxMtimeMs: number, signature: string}>}
   */
  async diskSnapshot(libraryItem) {
    const files = []
    const walk = async (dir, depth) => {
      let entries = []
      try {
        entries = await this.readdir(dir)
      } catch {
        return
      }
      for (const entry of entries) {
        const full = Path.join(dir, entry.name)
        if (entry.isDirectory()) {
          if (depth < 3) await walk(full, depth + 1)
          continue
        }
        try {
          const st = await this.stat(full)
          files.push({ path: full, size: st.size, mtimeMs: st.mtimeMs })
        } catch {
          files.push({ path: full, size: -1, mtimeMs: this.now() })
        }
      }
    }
    if (libraryItem.isFile) {
      try {
        const st = await this.stat(libraryItem.path)
        files.push({ path: libraryItem.path, size: st.size, mtimeMs: st.mtimeMs })
      } catch {
        // gone: the item is missing, the scanner deals with it
      }
    } else {
      await walk(libraryItem.path, 0)
    }
    files.sort((a, b) => (a.path < b.path ? -1 : 1))
    return {
      maxMtimeMs: files.reduce((m, f) => Math.max(m, f.mtimeMs || 0), 0),
      signature: files.map((f) => `${f.path}:${f.size}:${Math.round(f.mtimeMs)}`).join('|')
    }
  }

  async stepWaiting(state, libraryItem, library, settings) {
    if (this.getLibraryScanner().libraryLocks.has(library.id)) {
      this.queued(state, 'waiting', 'waiting for the library scan to finish', this.timing.libraryBusyMs)
      return this.save(state)
    }
    const skip = pipelineApplicability(libraryItem)
    if (skip) {
      // an ebook-only book is not applicable (nothing is wrong); missing or unreadable audio is a failure with its cause
      state.skip = skip.code
      return this.finish(state, skip.problem ? 'failed' : 'skipped', skip.reason)
    }
    const audioFp = chapterPlan.audioFingerprint(libraryItem.media.includedAudioFiles)
    if (!state.manual) {
      const disk = await this.diskSnapshot(libraryItem)
      const settleMs = settings.settleMinutes * MIN
      // a copy that keeps the original modified times (Explorer, robocopy, rsync -a) looks settled at once, so the
      // time the book was queued counts as a change too
      const age = this.now() - Math.max(disk.maxMtimeMs, state.queuedAt || 0)
      if (age < settleMs) {
        state.waitCheck = null
        this.queued(state, 'waiting', 'waiting for the files to settle', settleMs - age)
        return this.save(state)
      }
      const combined = `${audioFp}|${disk.signature}`
      if (!state.waitCheck || state.waitCheck.fingerprint !== combined || this.now() - state.waitCheck.at < this.timing.settleCheckMs) {
        if (!state.waitCheck || state.waitCheck.fingerprint !== combined) state.waitCheck = { fingerprint: combined, at: this.now() }
        this.queued(state, 'waiting', 'checking that the files are complete', Math.max(0, state.waitCheck.at + this.timing.settleCheckMs - this.now()))
        return this.save(state)
      }
    }
    state.waitCheck = null
    state.fingerprint = audioFp
    this.log(state, 'waiting', 'files settled')
    return this.advance(state, settings, null)
  }

  //
  // Step 2: repair
  //

  /**
   * MP3s whose stored length is off by more than a second (no seek header) put every chapter after them off. With
   * consent they are repaired (Mp3SeekIndexManager, originals kept as a backup, chapter times kept); without it the
   * step only records them and the chapters step stops for review. The worker never waits on the repair task: the
   * step comes back every repairPollMs until it ended.
   */
  async stepRepair(state, libraryItem, library, settings) {
    const manager = this.apiRouter?.mp3SeekIndexManager
    const poll = (reason) => {
      this.queued(state, 'repairing', reason, this.timing.repairPollMs)
      if (state.repair?.result === 'running') state.status = 'repairing'
      return this.save(state)
    }
    let lost = false
    if (state.repair?.result === 'running') {
      if (manager.getIsLibraryItemQueuedOrProcessing(libraryItem.id)) return poll('repairing the MP3 files')
      const result = manager.lastResults.get(libraryItem.id)
      if (result && result.finishedAt >= state.repair.startedAt) {
        const failed = result.files.filter((f) => f.status === 'failed').length
        if (failed) {
          state.repair = { ...state.repair, result: 'failed' }
          return this.finish(state, 'failed', `repair: ${failed} file(s) failed`)
        }
        state.repair = { ...state.repair, result: 'repaired', oldTotalDuration: result.oldTotalDuration, newTotalDuration: result.newTotalDuration, backupId: result.backupId || null }
        this.log(state, 'repair', `repaired ${state.repair.files} MP3 file(s), ${result.oldTotalDuration.toFixed(1)}s -> ${result.newTotalDuration.toFixed(1)}s`)
        return this.advance(state, settings, 'repair')
      }
      // no result: the server restarted during the repair, or the task failed before it began (twice: give up)
      if (state.repair.lost) return this.finish(state, 'failed', 'repair: the repair task ended without a result')
      lost = true
    }

    const status = await this.seekIndexStatus(libraryItem)
    if (status?.processing) return poll('waiting for the seek index repair of the item')
    if (!status?.needsRepairCount) {
      state.repair = { result: 'not-needed' }
      return this.advance(state, settings, 'repair')
    }
    const files = status.needsRepairCount
    const maxDrift = Math.round(status.maxDrift * 10) / 10
    // a single-file item is never repaired (as on the Tools page); its chapters stop at the drift check
    if (libraryItem.isFile) {
      state.repair = { result: 'unsupported', reason: 'single-file', files, maxDrift }
      this.log(state, 'repair', `the MP3 file is off by ${maxDrift}s; single-file books are not repaired`)
      return this.advance(state, settings, 'repair')
    }
    if (!(state.repairConsent || settings.autoRepairSeekIndex)) {
      state.repair = { result: 'needs-ok', files, maxDrift }
      this.log(state, 'repair', `${files} MP3 file(s) off by up to ${maxDrift}s, not repaired without an OK`)
      return this.advance(state, settings, 'repair')
    }
    if (state.dryRun) {
      state.repair = { result: 'would-repair', files, maxDrift, would: `would repair ${files} MP3 file(s)` }
      return this.advance(state, settings, 'repair')
    }
    // the seek index check again too: a repair started on the Tools page while the status was being read
    if (manager.getIsLibraryItemQueuedOrProcessing(libraryItem.id) || this.apiRouter.audioMetadataManager.getIsLibraryItemQueuedOrProcessing(libraryItem.id) || this.apiRouter.abMergeManager.getPendingTaskByLibraryItemId(libraryItem.id)) {
      return poll('waiting for another task on the item')
    }
    const task = manager.startRepair(state.userId || null, libraryItem, { chapters: 'keep' })
    state.repair = { result: 'running', taskId: task.id, files, maxDrift, startedAt: this.now(), ...(lost ? { lost } : {}) }
    this.log(state, 'repair', `repairing ${files} MP3 file(s) off by up to ${maxDrift}s`)
    return poll('repairing the MP3 files')
  }

  //
  // Step 3: matching
  //

  /**
   * Match the book on Audible. The paths, in order (state.match.path records the one that decided):
   * - asin-region: the book's ASIN is found in the library's region and is this book: kept, nothing written (an
   *   ASIN matched by hand, from tags or an earlier match is never replaced by a search)
   * - asin-other-region: the ASIN is not in the library's region but in another store's (rips from audible.in,
   *   .co.uk, ...; the AUDIBLE_LOCALE tag is tried first): that edition is the file's own, so it is scored like a
   *   search result and applied above the threshold, and the chapters step reads that region's chapters
   * - title-search: no ASIN, an ASIN no region knows (bogus), one that is plainly another book, or an
   *   other-region edition below the threshold: a title + author search in the library's region, then in the
   *   file's region when the tags name one. A match above the threshold replaces such an ASIN.
   * - title-search-other-store: the searches found the book (title and author agree) but no edition whose runtime fits
   *   the audio: the other Audible stores of the book's language are searched for the file's edition.
   * When a search matches nothing, a result that is the book and only its runtime holds back is scored again with the
   * runtime of its Audible chapters (measuredRuntimes): the catalogue runtime is rounded and can be a placeholder.
   * Below the threshold the book waits for review with the best candidates of every path; when the best one is the
   * book in an edition that does not fit the audio, as `other-edition` with that edition (state.match.edition); when the
   * files are a part of a release with a part missing and the book's edition runs far longer, as `audio-incomplete`
   * (state.match.incomplete): only the missing audio can fix it.
   */
  async stepMatching(state, libraryItem, library, settings) {
    const media = libraryItem.media
    const existingAsin = media.asin || null
    const provider = effectiveProvider(library, settings)
    if (existingAsin && !isAudibleProvider(provider)) {
      // nothing to check the ASIN against
      state.match = { result: 'existing-asin', asin: existingAsin }
      this.log(state, 'matching', `existing ASIN ${existingAsin}, not matched again`)
      return this.advance(state, settings, 'match')
    }
    if (!existingAsin && library.settings?.skipMatchingMediaWithIsbn && media.isbn) {
      // the library asks not to match books that have an ISBN (as the stock library match does)
      state.match = { result: 'skipped', reason: 'isbn' }
      this.log(state, 'matching', 'skipped: the book has an ISBN and the library skips matching those')
      return this.advance(state, settings, 'match')
    }
    if (!isAudibleProvider(provider)) {
      state.match = { result: 'skipped', reason: 'provider', provider }
      this.log(state, 'matching', `skipped: provider "${provider}" is not Audible`)
      return this.advance(state, settings, 'match')
    }

    // measures MP3s without a seek header, so the scores use their real length
    await this.measureSeekIndex(libraryItem)
    const libraryRegion = regionForProvider(provider)
    // without a language tag the audio is taken to be in the language of the library's store: a close translation of
    // the best candidate (the German edition the US store lists under the same title) then makes no ambiguity
    const item = { ...itemForScoring(libraryItem), storeLanguage: REGION_LANGUAGE[libraryRegion] || null }
    const minConfidence = state.trigger === 'fix' ? FIX_MIN_CONFIDENCE : settings.autoMatchMinConfidence
    const fileRegion = fileRegionOf(libraryItem)
    const finder = this.getBookFinder()
    /** every path tried, for the state and the log */
    const paths = []
    const decisions = []
    /** the other-region edition of the existing ASIN (the file's own): its chapters fit the file */
    let fileEdition = null
    let asinCheck = null

    if (existingAsin) {
      const lookup = await finder.findAudibleAsin(existingAsin, [libraryRegion, fileRegion].filter(Boolean))
      const tried = Array.isArray(lookup?.tried) ? lookup.tried : []
      if (lookup?.book && lookup.region === libraryRegion) {
        const score = scoreCandidate(item, lookup.book)
        if (!isOtherBook(score)) {
          state.match = { result: 'existing-asin', asin: existingAsin, path: 'asin-region', region: libraryRegion, confidence: score.confidence, provider, minConfidence }
          this.log(state, 'matching', `existing ASIN ${existingAsin} found in region ${libraryRegion} (${score.confidence} %), not matched again`)
          return this.advance(state, settings, 'match')
        }
        asinCheck = { asin: existingAsin, result: 'other-book', region: libraryRegion, title: score.title, confidence: score.confidence }
        paths.push({ path: 'asin-region', region: libraryRegion, result: 'other-book', confidence: score.confidence })
        this.log(state, 'matching', `existing ASIN ${existingAsin} is "${score.title}" (${score.confidence} %, capped by ${score.caps.join(', ')}): another book, searching by title`)
      } else if (lookup?.book) {
        const decision = this.annotate(pickMatch(item, [lookup.book], minConfidence), 'asin-other-region', lookup.region)
        decisions.push(decision)
        paths.push({ path: 'asin-other-region', region: lookup.region, result: decision.result, confidence: decision.confidence })
        this.logDecision(state, `ASIN ${existingAsin} in region ${lookup.region}`, decision)
        if (decision.result === 'matched') return this.applyMatch(state, libraryItem, library, settings, decision, { provider, minConfidence, existingAsin, paths })
        const score = decision.candidates[0]
        if (score && isOtherBook(score)) asinCheck = { asin: existingAsin, result: 'other-book', region: lookup.region, title: score.title, confidence: score.confidence }
        else fileEdition = { asin: existingAsin, region: lookup.region }
      } else {
        const libraryStatus = tried.find((t) => t.region === libraryRegion)?.status || null
        if (libraryStatus === 'error' || !tried.length) {
          // Audible could not be asked: as before, the ASIN is kept (the chapters step reads its chapters)
          state.match = { result: 'existing-asin', asin: existingAsin, path: 'asin-unverified', region: libraryRegion, provider, minConfidence }
          this.log(state, 'matching', `existing ASIN ${existingAsin} could not be checked (Audible lookup failed), kept`)
          return this.advance(state, settings, 'match')
        }
        if (tried.some((t) => t.status === 'error')) {
          // not in the library's region, and some other region could not be asked: try again later
          throw new Error(
            `the ASIN ${existingAsin} lookup failed in region(s) ${tried
              .filter((t) => t.status === 'error')
              .map((t) => t.region)
              .join(', ')}`
          )
        }
        asinCheck = { asin: existingAsin, result: 'not-found' }
        paths.push({ path: 'asin', region: null, result: 'not-found', confidence: null })
        this.log(state, 'matching', `existing ASIN ${existingAsin} is not on Audible in any region, searching by title`)
      }
    }

    // title + author search: the library's region, then the store the file comes from
    const regions = [libraryRegion, ...(fileRegion && fileRegion !== libraryRegion ? [fileRegion] : [])]
    /** the language of the audio: a candidate in another one is a translation, not an edition */
    const language = expectedLanguage(item, libraryRegion)
    const searchRegion = async (region, path) => {
      const searchProvider = region === libraryRegion ? provider : `audible.${region}`
      const results = await this.titleSearch(finder, libraryItem, item, searchProvider)
      let picked = pickMatch(item, results, minConfidence)
      // only when the catalogue runtimes decide nothing: a match they make is never re-scored
      if (picked.result !== 'matched') picked = pickMatch(item, await this.measuredRuntimes(state, finder, item, results, region, language), minConfidence)
      this.logDecision(state, `title search "${searchTitleFor(item)}" in region ${region}`, picked)
      // the tags may be noisy (a series code in the title, the narrator as author, a typo): more searches, pooled; not
      // in the other stores, which are only asked once the library's store found the book through the tags
      if (picked.result !== 'matched' && path !== 'title-search-other-store') {
        const wider = await this.widerSearch(state, finder, libraryItem, item, searchProvider, results, minConfidence, region, language)
        if (wider) picked = wider
      }
      const decision = this.annotate(picked, path, region)
      decisions.push(decision)
      paths.push({ path: decision.path, region, result: decision.result, confidence: decision.confidence, ...(decision.searches ? { searches: decision.searches } : {}) })
      return decision
    }
    for (const region of regions) {
      const decision = await searchRegion(region, region === libraryRegion ? 'title-search' : 'title-search-file-region')
      if (decision.result === 'matched') return this.applyMatch(state, libraryItem, library, settings, decision, { provider, minConfidence, existingAsin, paths, fileEdition, asinCheck })
    }

    // the book was found but no edition's runtime fits the audio: the other Audible stores of its language may sell
    // the file's edition (a UK recording, the original release of a book one store only sells re-released)
    const sameBook = () =>
      decisions
        .filter((d) => d.result === 'needs-review' && d.reason === 'low-confidence')
        .flatMap((d) => d.candidates)
        .filter((c) => isSameBookOtherRuntime(c, language))
        .sort((a, b) => b.confidence - a.confidence)[0] || null
    const near = sameBook()
    if (near) {
      const searched = new Set(regions)
      const storeLanguage = near.language || language
      const stores = storesForLanguage(storeLanguage).filter((r) => !searched.has(r))
      if (stores.length) this.log(state, 'matching', `"${near.title}" (${near.asin}, ${near.durationMin} min) is the book but not this audio's runtime: searching the ${storeLanguage} stores ${stores.join(', ')}`)
      for (const region of stores) {
        const decision = await searchRegion(region, 'title-search-other-store')
        if (decision.result === 'matched') return this.applyMatch(state, libraryItem, library, settings, decision, { provider, minConfidence, existingAsin, paths, fileEdition, asinCheck })
      }
    }

    // no path decided: review, with the best candidates of every path
    const best = decisions.reduce((b, d) => (d.confidence !== null && (!b || b.confidence === null || d.confidence > b.confidence) ? d : b), decisions[0] || null)
    const candidates = decisions
      .flatMap((d) => d.candidates)
      .sort((a, b) => b.confidence - a.confidence)
      .filter((c, i, all) => all.findIndex((o) => o.asin === c.asin) === i)
      .slice(0, KEEP_CANDIDATES)
    let reason = best?.reason || 'no-match'
    // the best candidate is the book, only its edition is not this audio's: say so (the review decides; its Audible
    // chapters can never be this audio's)
    const closest = reason === 'low-confidence' ? sameBook() : null
    const edition = closest && candidates[0]?.asin === closest.asin && isCloseEdition(closest) ? { ...otherEditionOf(item, closest), region: closest.region } : null
    if (edition) {
      reason = 'other-edition'
      this.log(state, 'matching', `other edition: Audible has "${edition.title}" (${edition.asin}/${edition.region}) at ${edition.runtimeMin} min, the audio is ${edition.audioMin} min (${edition.diffPct} % off, narrator ${edition.sameNarrator}); no store sells an edition that fits`)
    }
    // the files are one part of a release whose other part(s) are missing, and the book's edition runs far longer: the
    // audio is incomplete, no match or chapter list can fit it (Nemesis Games: only "Part 2", 471 of 1086 min)
    const incomplete = !edition && reason === 'low-confidence' ? this.incompleteAudioOf(item, libraryItem, best, decisions, language) : null
    if (incomplete) {
      reason = 'audio-incomplete'
      this.log(state, 'matching', `${incompleteText(incomplete)}: the files are ${incomplete.parts.kind} ${incomplete.parts.present.join(', ')} (${incomplete.parts.source}), Audible's "${incomplete.title}" (${incomplete.asin}/${incomplete.region}) runs ${incomplete.runtimeMin} min`)
    }
    state.match = {
      result: 'needs-review',
      reason,
      confidence: best?.confidence ?? null,
      asin: best?.asin ?? null,
      path: best?.path || null,
      region: best?.region || null,
      provider,
      minConfidence,
      paths,
      ...(existingAsin ? { existingAsin } : {}),
      ...(asinCheck ? { asinCheck } : {}),
      ...(fileEdition ? { fileEdition } : {}),
      ...(edition ? { edition } : {}),
      ...(incomplete ? { incomplete } : {}),
      candidates
    }
    if (state.dryRun) state.match.would = `would need review: match ${reason}${best?.confidence !== null && best?.confidence !== undefined ? ` (best ${best.confidence} %)` : ''}`
    // chapters and the EPUB depend on the right book
    return this.finish(state, 'needs-review', `match: ${incomplete ? incompleteText(incomplete) : reason}`)
  }

  /**
   * The book's audio is a part of a release with a part missing (audioCompleteness): the files leave a part out and
   * the book's shortest edition in the audio's language (title and author agree, only the runtime holds it back, and
   * it scores as well as the best candidate) runs longer than the audio by more than the edition cap.
   *
   * @returns {Object|null} incompleteAudio with the edition's region
   */
  incompleteAudioOf(item, libraryItem, best, decisions, language) {
    const parts = releaseParts(libraryItem.media.includedAudioFiles, libraryItem.media.title)
    if (!parts?.missing.length || !best || best.confidence === null) return null
    const editions = decisions
      .filter((d) => d.result === 'needs-review' && d.reason === 'low-confidence')
      .flatMap((d) => d.candidates)
      .filter((c) => isSameBookOtherRuntime(c, language) && c.confidence >= best.confidence && c.durationMin > 0)
      // an edition Audible says is in the audio's language first, then the shortest
      .sort((a, b) => (b.language === language) - (a.language === language) || a.durationMin - b.durationMin)
    const edition = editions[0]
    const incomplete = edition ? incompleteAudio(item, edition, parts) : null
    return incomplete ? { ...incomplete, region: edition.region } : null
  }

  /** pickMatch's decision with the path and region it came from (also on its candidates, for the review UI) */
  annotate(decision, path, region) {
    return { ...decision, path, region, candidates: decision.candidates.map((c) => ({ ...c, path, region })) }
  }

  logDecision(state, what, decision) {
    const scores = decision.candidates.map(
      (c) =>
        `${c.asin} ${c.confidence}% [${Object.entries(c.components)
          .map(([k, v]) => `${k} ${v}`)
          .join(', ')}${c.language ? `, ${c.language}` : ''}${c.caps.length ? `; capped by ${c.caps.join(', ')}` : ''}]`
    )
    this.log(state, 'matching', `${what}: ${decision.result}${decision.reason ? ` (${decision.reason})` : ''}; ${scores.join(' | ') || 'no candidates'}`)
  }

  /**
   * The search results with the runtime Audible measured for an edition's chapters in place of its catalogue runtime,
   * for the results that are the book and are held back by their runtime alone (isSameBookOtherRuntime). The catalogue
   * runtime is rounded to the minute and can be a placeholder (a pre-release keeps it after the audio is out: Invisible
   * Women 720 min, its chapters 564.8 min); the chapter runtime is the length of the audio the chapters are for, the
   * runtime the chapters step compares. A result whose chapters cannot be had keeps its catalogue runtime. Only asked
   * for when the catalogue runtimes match nothing, so a match they make costs no extra requests and never changes.
   *
   * @returns {Promise<Object[]>}
   */
  async measuredRuntimes(state, finder, item, results, region, language = null) {
    const out = []
    for (const r of results) {
      if (!r?.asin || !isSameBookOtherRuntime(scoreCandidate(item, r), language)) {
        out.push(r)
        continue
      }
      const data = await finder.findChapters(r.asin, region).catch(() => null)
      // with or without Audible's branding, whichever is closer to the audio, as the chapters step compares them
      const { runtimeSec } = chapterPlan.pickAudibleSource(data, item.durationSec)
      if (!Number.isFinite(runtimeSec) || runtimeSec <= 0) {
        out.push(r)
        continue
      }
      const measured = Math.round((runtimeSec / 60) * 100) / 100
      if (Math.abs(measured - r.duration) >= 1) this.log(state, 'matching', `${r.asin}/${region}: catalogue runtime ${r.duration} min, its chapters ${measured} min`)
      out.push({ ...r, duration: measured, catalogDuration: r.duration })
    }
    return out
  }

  /**
   * Audible title + author search with a cleaned title ("(Unabridged)", series and book number decorations dropped),
   * then the title as it is when the cleaned one finds nothing.
   *
   * @returns {Promise<Object[]>} at most MAX_CANDIDATES results
   */
  async titleSearch(finder, libraryItem, item, provider) {
    const media = libraryItem.media
    const query = searchTitleFor(item)
    let results = await finder.search(libraryItem, provider, query, media.authorName, media.isbn, null, { maxFuzzySearches: 2 })
    if ((!Array.isArray(results) || !results.length) && query !== media.title && media.title) {
      results = await finder.search(libraryItem, provider, media.title, media.authorName, media.isbn, null, { maxFuzzySearches: 1 })
    }
    return (Array.isArray(results) ? results : []).slice(0, MAX_CANDIDATES)
  }

  /**
   * After a title search without a confident match: title + author searches with the tidied title, the folder and
   * album titles, the author field's single names, the other local author records and the narrators
   * (searchQueriesFor), then, when none finds anything, Audible keyword searches (typo tolerant). The results are
   * pooled with the first search's and scored together, so another edition found by any search still makes the match
   * ambiguous. Stops at the first confident match.
   *
   * @returns {Promise<Object|null>} the pooled decision (with `searches`, the number of extra searches), or null when
   *   there was nothing else to search
   */
  async widerSearch(state, finder, libraryItem, item, provider, firstResults, minConfidence, region = null, language = null) {
    const { searches, titles, authors } = searchQueriesFor(item)
    const pool = []
    const seen = new Set()
    const addResults = (results) => {
      for (const r of (Array.isArray(results) ? results : []).slice(0, MAX_CANDIDATES)) {
        if (!r || typeof r !== 'object') continue
        const key = r.asin || `${r.title}|${r.author}|${r.duration}`
        if (seen.has(key)) continue
        seen.add(key)
        pool.push(r)
      }
    }
    addResults(firstResults)
    const firstCount = pool.length
    const maxPool = MAX_CANDIDATES * (1 + MAX_EXTRA_SEARCHES + MAX_KEYWORD_SEARCHES)
    let decision = null
    let count = 0
    const tryPool = (what) => {
      decision = { ...pickMatch(item, pool, minConfidence, maxPool), searches: count }
      this.logDecision(state, what, decision)
      return decision.result === 'matched'
    }
    for (const q of searches) {
      count++
      const results = await finder.search(libraryItem, provider, q.title, q.author, null, null, { maxFuzzySearches: 0 })
      if (!Array.isArray(results) || !results.length) continue
      addResults(results)
      if (tryPool(`title search "${q.title}" by "${q.author}"`)) return decision
    }
    if (!pool.length && typeof finder.searchAudibleKeywords === 'function') {
      const keywords = uniqueKeywords(titles[0], authors.slice(0, MAX_KEYWORD_SEARCHES))
      for (const k of keywords) {
        count++
        const results = await finder.searchAudibleKeywords(libraryItem, provider, k)
        if (!Array.isArray(results) || !results.length) continue
        addResults(results)
        if (tryPool(`keyword search "${k}"`)) return decision
      }
    }
    // nothing found beyond the first search: its decision (with measured runtimes) stands
    if (!count || pool.length === firstCount) return null
    if (decision?.result === 'matched') return decision
    // as for the first search: when the catalogue runtimes decide nothing, the chapter runtimes of the same book
    const measured = { ...pickMatch(item, await this.measuredRuntimes(state, finder, item, pool, region, language), minConfidence, maxPool), searches: count }
    this.logDecision(state, 'pooled searches with chapter runtimes', measured)
    return measured
  }

  /**
   * Apply a match decision (dry run: only record it). An existing ASIN is replaced only when the decision came from a
   * title search after the ASIN proved bogus, another book, or an edition below the threshold.
   */
  async applyMatch(state, libraryItem, library, settings, decision, { provider, minConfidence, existingAsin = null, paths = [], fileEdition = null, asinCheck = null }) {
    const replacesAsin = !!existingAsin && decision.asin !== existingAsin
    state.match = {
      result: 'matched',
      reason: null,
      confidence: decision.confidence,
      asin: decision.asin,
      path: decision.path,
      region: decision.region,
      provider,
      minConfidence,
      paths,
      ...(existingAsin ? { existingAsin } : {}),
      ...(asinCheck ? { asinCheck } : {}),
      ...(fileEdition ? { fileEdition } : {}),
      candidates: decision.candidates
    }
    if (state.dryRun) {
      const via = decision.path === 'title-search' ? '' : ` (${decision.path}, region ${decision.region})`
      state.match.would = `would match ${decision.asin}${via} at ${decision.confidence} %${replacesAsin ? `, replacing ASIN ${existingAsin}` : ''}`
      return this.advance(state, settings, 'match')
    }

    const candidate = clone(decision.candidate)
    // a marketing line in the subtitle field is not written into the book
    if (isBlurbSubtitle(candidate.subtitle)) candidate.subtitle = null
    const applied = await this.getLibraryScanner().runWithLibraryLock(library.id, async () => {
      const blocked = await this.writeBlocked(state)
      if (blocked) return { blocked }
      const fresh = await Database.libraryItemModel.getExpandedById(libraryItem.id)
      if (!fresh?.media) return { gone: true }
      if ((fresh.media.asin || null) !== existingAsin) return { asinChanged: true, asin: fresh.media.asin || null }
      // the ASIN being replaced, and a blurb the tags put in the subtitle, give way to the match (quick match only
      // fills empty fields)
      if (replacesAsin) fresh.media.asin = null
      const blurb = isBlurbSubtitle(fresh.media.subtitle) ? fresh.media.subtitle : null
      if (blurb) fresh.media.subtitle = null
      const result = await this.getScanner().applyBookMatch(this.apiRouter, fresh, candidate, {})
      return { result, clearedSubtitle: blurb && result?.updated ? blurb : null }
    })
    if (applied.blocked) throw new StepSuperseded(applied.blocked)
    if (applied.gone) return this.finish(state, 'failed', 'the library item no longer exists')
    if (applied.asinChanged) {
      state.match = { ...state.match, result: 'existing-asin', asin: applied.asin }
      this.log(state, 'matching', `the ASIN changed meanwhile (${applied.asin || 'removed'}), not matched`)
    } else {
      state.match.applied = true
      if (replacesAsin) state.match.replacedAsin = existingAsin
      if (applied.clearedSubtitle) state.match.clearedSubtitle = applied.clearedSubtitle
      this.log(state, 'matching', `applied ${decision.asin} via ${decision.path} (region ${decision.region}, ${decision.confidence} %)${replacesAsin ? `, replacing ASIN ${existingAsin}` : ''}${applied.clearedSubtitle ? ', blurb subtitle removed' : ''} (${applied.result?.updated ? 'updated' : 'no changes'})`)
    }
    return this.advance(state, settings, 'match')
  }

  //
  // Step 4: chapters
  //

  /**
   * Snap with the retry contract of POST /chapters/snap: when a run is not complete, run again with the proposed
   * chapters and the not-analysed indexes, as long as every round analyses more (up to MAX_SNAP_ROUNDS). No HTTP budget
   * here (deadline 30 min per round): running out of time never ends the analysis early.
   *
   * @returns {Promise<Object>} merged snap response
   */
  async runSnapRounds({ libraryItemId, timeline, T, chapters, itemChapters, check = () => {}, signal = null }) {
    let input = chapterSnap.validateChapters(
      chapters.map((c, i) => ({ id: i, title: c.title, start: c.start })),
      T
    )
    let indexes = null
    let merged = null
    for (let round = 1; round <= MAX_SNAP_ROUNDS; round++) {
      check()
      const response = await this.snapRunner.runSnap({
        libraryItemId,
        timeline,
        T,
        chapters: input,
        itemChapters,
        indexes,
        options: { ...chapterSnap.DEFAULT_OPTIONS },
        deadlineMs: this.timing.snapDeadlineMs,
        ...(this.detect ? { detect: this.detect } : {}),
        signal,
        verifiers: []
      })
      if (!merged) merged = response
      else {
        merged = {
          ...response,
          chapters: response.chapters.map((c, i) => (indexes.has(i) ? c : { ...merged.chapters[i], index: i })),
          warnings: [...merged.warnings, ...response.warnings],
          stats: { ...response.stats, rounds: round }
        }
      }
      merged.stats = { ...merged.stats, rounds: round }
      const notAnalysed = merged.chapters.filter((c) => c.reason === chapterSnap.REASONS.NOT_ANALYSED).map((c) => c.index)
      merged.complete = response.complete && !notAnalysed.length && !merged.chapters.some((c) => c.reason === chapterSnap.REASONS.ANALYSIS_FAILED)
      if (merged.complete || !notAnalysed.length) break
      // no progress in this round: what is left fails for another reason
      if (indexes && notAnalysed.length >= indexes.size) break
      input = chapterSnap.validateChapters(merged.proposedChapters, T)
      indexes = new Set(notAnalysed)
    }
    return merged
  }

  /**
   * Speech check the snap proposals in chunks of SPEECH_CHUNK starts (the HTTP request size), each with its own
   * deadline. Verdicts already in `speech` are not checked again. A chunk that runs out of time but checked some starts
   * is not a failure: the rest goes into the next chunk, until every start is checked. Only a chunk that checks nothing
   * (chapterbot busy, failing or unreachable) stops the run; the step then retries with a backoff.
   *
   * Two passes. The plain check (chapterbotSpeech.createVerifier: 8 s before and 10 s after each start) listens to every
   * start. Then, with a sidecar that transcribes (/v1/transcribe), the starts it did not confirm (needsLocate) get the
   * heading search of the chapter editor (chapterLocate.createLocator, as POST /chapters/snap runs it): a heading read a
   * few seconds or minutes away from the start is found, and a start whose heading is not heard is predicted from the
   * headings around it. Its verdict is kept in `speech[i].locate`; placeLocated moves the starts once both passes are in.
   * The starts the plain check confirmed and the headings found are the locator's anchors (seedAnchors), so a list that
   * drifts is followed across chunks and restarts. A start the plain check confirmed is never searched again: a long
   * transcription window can lose words a short clip has (Whisper skips a stretch after a long silence).
   *
   * @returns {Promise<{busy: boolean, unchecked: number[], warnings: string[], progress: boolean}>}
   */
  async runSpeechCheck({ snap, timeline, speech, bookTitle = '', onChunk, check = () => {}, signal = null }) {
    const titles = snap.chapters.map((c) => c.title)
    // the book's title: file labels ("<Book> - 03") are listened to for the heading left in them (chapterbotSpeech.fileLabels)
    const common = { titles, bookTitle, skipReasons: chapterSnap.SKIP_REASONS, client: this.speechClient, now: this.now, deadlineMs: this.timing.speechChunkDeadlineMs, maxStarts: SPEECH_CHUNK }
    const plainWanted = snap.chapters.filter((c) => c.index > 0 && c.proposedStart >= 1 && !chapterSnap.SKIP_REASONS.has(c.reason) && !(String(c.index) in speech))
    const plain = await this.runSpeechChunks({
      wanted: plainWanted,
      done: (c) => String(c.index) in speech,
      makeVerifier: () => chapterbotSpeech.createVerifier({ ...common, batchSize: SPEECH_CHUNK }),
      store: (v) => (speech[String(v.index)] = { speech: v.speech ?? null, confidence: v.confidence ?? null }),
      timeline,
      onChunk,
      check,
      signal
    })
    if (plain.unchecked.length || typeof this.speechClient.transcribe !== 'function') return plain

    const locateWanted = snap.chapters.filter((c) => this.needsLocate(c, speech[String(c.index)]))
    // one budget for the wider searches of the whole book (chapterLocate LADDER_GIVE_UP)
    const ladder = { hits: 0, misses: 0 }
    const located = await this.runSpeechChunks({
      wanted: locateWanted,
      done: (c) => !!speech[String(c.index)]?.locate,
      makeVerifier: () => chapterLocate.createLocator({ ...common, leadSec: chapterSnap.DEFAULT_OPTIONS.leadSec, fallback: chapterbotSpeech.createVerifier({ ...common, batchSize: SPEECH_CHUNK }), seedAnchors: this.locatedAnchors(snap, speech), ladder }),
      store: (v) => {
        const entry = speech[String(v.index)]
        if (!entry) return
        entry.locate = { speech: v.speech ?? null, confidence: v.confidence ?? null }
        if (Number.isFinite(v.start)) Object.assign(entry.locate, { start: v.start, headingAt: Number.isFinite(v.headingAt) ? v.headingAt : v.start, ...(v.predicted ? { predicted: true } : {}), ...(v.predictedNear ? { predictedNear: true } : {}), ...(v.leadIn ? { leadIn: true } : {}) })
      },
      timeline,
      onChunk,
      check,
      signal
    })
    return { busy: located.busy, unchecked: located.unchecked, warnings: [...plain.warnings, ...located.warnings], progress: plain.progress || located.progress }
  }

  /** One pass of runSpeechCheck: `wanted` in chunks, until done(c) for each or a chunk checks nothing */
  async runSpeechChunks({ wanted, done, makeVerifier, store, timeline, onChunk, check, signal }) {
    const warnings = []
    let busy = false
    let progress = false
    let pending = wanted.filter((c) => !done(c))
    while (pending.length) {
      check()
      const chunk = pending.slice(0, SPEECH_CHUNK)
      const proposals = chunk.map((c) => Object.freeze({ index: c.index, originalStart: c.originalStart, proposedStart: c.proposedStart, reason: c.reason, confidence: c.confidence, pause: c.pause }))
      const outcome = (await makeVerifier().verify({ proposals, timeline, signal })) || {}
      check()
      const verdicts = Array.isArray(outcome) ? outcome : outcome.verdicts || []
      const chunkWarnings = Array.isArray(outcome.warnings) ? outcome.warnings : []
      warnings.push(...chunkWarnings)
      for (const v of verdicts) if (v && Number.isInteger(v.index)) store(v)
      if (onChunk) await onChunk()
      const left = pending.filter((c) => !done(c))
      if (left.length === pending.length) {
        // nothing checked: busy (429/503) or failed, the rest is retried later
        busy = chunkWarnings.some((w) => /busy/i.test(w))
        break
      }
      // a time limit inside the chunk only means one more chunk
      progress = true
      pending = left
    }
    return { busy, unchecked: wanted.filter((c) => !done(c)).map((c) => c.index), warnings, progress }
  }

  /**
   * A start the plain check did not confirm: its heading not heard (where one is expected), heard LATE or EARLY, or a
   * confidence below high. A start where another chapter's number is heard ("Chapter 86" at "Chapter 88") is a chapter
   * start whose titles are off (chapterPlan.retitleFromSpeech), so it is not searched.
   */
  needsLocate(c, entry) {
    if (!entry || c.index === 0 || c.proposedStart < 1 || chapterSnap.SKIP_REASONS.has(c.reason)) return false
    const s = entry.speech
    if (!s) return false
    if (s.late || s.early) return true
    if (s.heard && s.heading !== true && chapterLocate.headingShift(c.title, s.heard) !== null) return false
    const confidence = entry.confidence ? chapterSnap.lowerConfidence(c.confidence, entry.confidence) : c.confidence
    return confidence !== 'high' || (s.heading !== true && s.expected !== false)
  }

  /**
   * The locator's anchors, keyed on the source list's start: the headings it found, and the starts where the plain
   * check heard the heading right at the start
   *
   * @returns {{ref: number, found: number}[]}
   */
  locatedAnchors(snap, speech) {
    const anchors = []
    for (const c of snap.chapters) {
      const v = speech[String(c.index)]
      if (!v || c.index === 0) continue
      const loc = v.locate
      if (loc && Number.isFinite(loc.start) && !loc.predicted) anchors.push({ ref: c.originalStart, found: loc.start })
      else if (!loc && v.speech?.heading === true && !v.speech.late && !v.speech.early) anchors.push({ ref: c.originalStart, found: c.proposedStart })
    }
    return anchors
  }

  /**
   * Located headings onto their pauses (chapterSnapRunner.placeLocatedStarts), once every chapter is speech checked:
   * index -> the start, reason, confidence and pause it gets (mergeSpeech applies them). The speech of a start the
   * locator found the heading for, or that moved to its prediction, becomes the locator's (heard there); every other
   * start keeps the plain check's verdict. Changes `speech` in place.
   *
   * @returns {Promise<Object<string, {proposedStart: number, reason: string, confidence: string, pause: Object|null}>>}
   */
  async placeLocated({ snap, speech, timeline, T, signal = null }) {
    const found = (loc) => !!loc && Number.isFinite(loc.start) && !loc.predicted
    const verdicts = Object.entries(speech)
      .filter(([, v]) => v?.locate && Number.isFinite(v.locate.start))
      .map(([index, v]) => ({ index: Number(index), start: v.locate.start, headingAt: v.locate.headingAt, predicted: !!v.locate.predicted, predictedNear: !!v.locate.predictedNear, leadIn: !!v.locate.leadIn }))
    const useLocate = (index) => {
      const v = speech[index]
      if (v.plain) return
      v.plain = { speech: v.speech, confidence: v.confidence }
      v.speech = v.locate.speech
      v.confidence = v.locate.confidence
    }
    for (const [index, v] of Object.entries(speech)) if (found(v?.locate)) useLocate(index)
    if (!verdicts.length) return {}
    // speech on the chapters: a heading heard LATE or EARLY stays low confidence where it lands
    const chapters = this.mergeSpeech(snap, speech).chapters
    const changed = await chapterSnapRunner.placeLocatedStarts({
      chapters,
      verdicts,
      timeline,
      T,
      options: { ...chapterSnap.DEFAULT_OPTIONS },
      signal,
      deadlineMs: this.timing.snapDeadlineMs,
      ...(this.detect ? { detect: this.detect } : {})
    })
    const placed = Object.fromEntries([...changed.entries()].map(([index, p]) => [String(index), p]))
    // a start moved to its prediction: what is heard there
    for (const [index, p] of Object.entries(placed)) if (p.reason === chapterSnap.REASONS.ALIGNED_TO_HEADINGS && speech[index]?.locate?.predicted) useLocate(index)
    return placed
  }

  /**
   * Listen again with a clip that starts in the previous sentence, at starts where no heading was heard
   * (chapterPlan.recheckTargets): Whisper drops a short first word ("36.") after a second or two of silence. The part
   * after the words the before clip ended with is assessed (chapterbotSpeech.textAfterAnchor). Titles are the ones the
   * chapters would get (with titles from the speech), so a renumbered "Chapter 36" is checked as such. Verdicts are
   * merged into `speech` (chapterPlan.acceptRecheck); a busy or failing sidecar leaves the first verdicts as they are.
   *
   * @returns {Promise<{rechecked: number, confirmed: number, failed: boolean}>} failed: chapterbot did not answer a
   *   batch (busy or failing); the verdicts of the batches before it are kept, the rest is listened to again later
   */
  async runHeadingRecheck({ snap, timeline, speech, placed = null, T, check = () => {}, signal = null }) {
    const pre = chapterPlan.applyRetitle(this.mergeSpeech(snap, speech, placed), T)
    const targets = chapterPlan.recheckTargets(pre.snap)
    if (!targets.length) return { rechecked: 0, confirmed: 0, failed: false }
    const titles = (pre.suggested || pre.snap.proposedChapters).map((c) => c.title)
    let files
    try {
      files = this.speechClient.mapFiles(timeline)
    } catch {
      return { rechecked: 0, confirmed: 0, failed: false }
    }
    // whole chunks per request, like the speech check (a sidecar with WORKERS > 1 runs their clips in parallel)
    return chapterSpeechCheck.recheckHeadings({ chapters: pre.snap.chapters, speech, titles, files, client: this.speechClient, signal, timeoutMs: this.timing.speechChunkDeadlineMs, check })
  }

  /**
   * The snap response with the speech verdicts filled in. A verdict may only lower confidence; the starts the speech
   * check located (`placed`, see placeLocated) move, with the reason and confidence of their placement. A start whose
   * own heading opens the speech heard there is high confidence (chapterSnap.headingConfirmsStart, `headingConfirmed`).
   */
  mergeSpeech(snap, speech, placed = null) {
    const merged = clone(snap)
    let moved = false
    for (const [pos, c] of merged.chapters.entries()) {
      const p = placed?.[String(c.index)]
      if (p) {
        moved = moved || p.proposedStart !== c.proposedStart
        c.proposedStart = p.proposedStart
        c.delta = Math.round((c.proposedStart - c.originalStart) * 1000) / 1000
        c.changed = c.delta !== 0
        c.reason = p.reason
        c.confidence = p.confidence
        c.pause = p.pause
      }
      const v = speech[String(c.index)]
      if (!v) continue
      c.speech = v.speech
      if (v.confidence) c.confidence = chapterSnap.lowerConfidence(c.confidence, v.confidence)
      // the chapter's own heading opens the speech heard at its start: confirmed as a located heading is
      if (c.confidence !== 'high' && chapterSnap.headingConfirmsStart(c, c.title, merged.chapters[pos - 1]?.title ?? null)) {
        c.confidence = 'high'
        c.headingConfirmed = true
      }
    }
    // a section shorter than its after clip is judged on its own speech, not the next chapter's heading
    const cut = chapterbotSpeech.sectionSpeech(merged.chapters.map((c) => ({ index: c.index, start: c.proposedStart, title: c.title, speech: c.speech })))
    for (const c of merged.chapters) if (cut.has(c.index)) c.speech = cut.get(c.index)
    if (moved && Array.isArray(merged.proposedChapters)) {
      merged.proposedChapters = merged.proposedChapters.map((pc, i) => ({ ...pc, start: merged.chapters[i].proposedStart, end: i + 1 < merged.chapters.length ? merged.chapters[i + 1].proposedStart : pc.end }))
      if (merged.stats) merged.stats = { ...merged.stats, moved: merged.chapters.filter((c) => c.changed).length }
    }
    return merged
  }

  async stepChapters(state, libraryItem, library, settings) {
    const provider = effectiveProvider(library, settings)
    const prev = state.chapters || {}
    // pendingHash: chapters the pipeline was applying when the server stopped (see applyProposal)
    const keep = { appliedHash: prev.appliedHash || prev.pendingHash || null }
    if (!isAudibleProvider(provider)) {
      state.chapters = { ...keep, result: 'skipped', reason: 'provider' }
      this.log(state, 'chapters', `skipped: provider "${provider}" is not Audible`)
      return this.advance(state, settings, 'chapters')
    }
    const media = libraryItem.media
    const timeline = chapterSnap.buildTimeline(media.includedAudioFiles)
    const T = chapterSnap.computeDuration(timeline, media.duration)
    /** safe point: a cancel stops the step here (nothing is written after it) */
    const check = () => this.throwIfCancelled(state)
    const current = plainChapters(media.chapters)
    const scannerChapters = plainChapters(this.getScannerChapters(media.title, media.includedAudioFiles))
    const kind = chapterPlan.classifyChapters(current, scannerChapters, keep.appliedHash)
    const extra = []
    if (kind === 'user') {
      const bad = chapterPlan.clearlyBad(current, T)
      if (!bad && !state.force) {
        state.chapters = { ...keep, result: 'kept', reason: 'user-edited', current: kind }
        this.log(state, 'chapters', 'kept: chapters were edited by a person')
        return this.advance(state, settings, 'chapters')
      }
      // never changed without review
      extra.push('user-edited')
      if (bad) extra.push(`current-${bad}`)
    }

    // source
    const asin = media.asin || (state.dryRun && state.match?.result === 'matched' ? state.match.asin : null)
    let source = null
    let proposedInput = null
    // the region the match found the ASIN in (another store's edition), else the library's; then the file's own
    // edition when the match is another one: chapter times are per edition, so the one whose runtime fits the audio wins
    const lookups = []
    if (asin) lookups.push({ asin, region: (state.match?.asin === asin && state.match?.region) || regionForProvider(provider) })
    const fileEdition = state.match?.fileEdition
    if (fileEdition?.asin && !lookups.some((l) => l.asin === fileEdition.asin && l.region === fileEdition.region)) lookups.push({ asin: fileEdition.asin, region: fileEdition.region })
    const RANK = { aligned: 0, near: 1 }
    for (const { asin: lookupAsin, region } of lookups) {
      const data = await this.getBookFinder().findChapters(lookupAsin, region)
      const audible = chapterPlan.pickAudibleSource(data, T)
      this.log(state, 'chapters', `Audible chapters ${lookupAsin}/${region}: ${audible.result}${audible.diffSec !== null ? `, ${audible.variant} runtime off by ${audible.diffSec}s` : ''}`)
      const candidate = { kind: audible.result, asin: lookupAsin, region, variant: audible.variant, diffSec: audible.diffSec, runtimeSec: audible.runtimeSec, isAccurate: audible.isAccurate, chapters: audible.chapters.length, groups: chapterPlan.chapterGroups(audible.chapters) }
      const better = audible.result in RANK && (!proposedInput || RANK[audible.result] < RANK[source.kind])
      if (better) {
        source = candidate
        proposedInput = audible.chapters
      } else if (!source) source = candidate
      if (source.kind === 'aligned') break
    }
    if (!proposedInput) {
      // no Audible list fits the audio: the book's own chapters are checked instead (chapterPlan.ownChapters), the
      // files' (scanner), the ones an earlier run checked or applied (pipeline), a person's (always reviewed), or the
      // files' when the current ones are missing or broken
      const own = chapterPlan.ownChapters({ kind, current, scannerChapters, T })
      if (own) {
        source = { ...(source || {}), kind: 'scanner', fallbackFrom: source?.kind || null, ...(own.own === 'user' || own.own === 'files' ? { own: own.own } : {}) }
        proposedInput = own.chapters
      } else {
        // nothing to check: say why (another edition's list, none at Audible, no ASIN; no chapters of its own)
        const none = chapterPlan.noChapterSource({ asin: source?.asin || asin, source, current, scannerChapters, T })
        state.chapters = { ...keep, result: 'needs-review', reason: 'no-chapter-source', why: none.why, own: none.own, current: kind, source }
        if (state.dryRun) state.chapters.would = `would need review: ${none.text}`
        this.log(state, 'chapters', none.text)
        return this.finish(state, 'needs-review', `chapters: ${none.text}`)
      }
    }
    const sourceHash = chapterPlan.chaptersHash(proposedInput)
    const fingerprint = chapterPlan.audioFingerprint(media.includedAudioFiles)

    // MP3s whose estimated duration is off put every later chapter off too: snapping would only fit chapters to a
    // wrong timeline. The repair rewrites the files, so it is never run from here; a person starts it.
    const seekIndex = await this.seekIndexStatus(libraryItem)
    if (seekIndex?.needsRepairCount) {
      const drift = Math.round(seekIndex.maxDrift * 10) / 10
      // a single-file item cannot be repaired: its own reason, so nothing offers a repair that would be refused
      const reason = libraryItem.isFile ? 'seek-index-single-file' : 'needs-seek-index-repair'
      const why = libraryItem.isFile ? `the MP3 file reports the wrong length (off by ${drift}s) and single-file books cannot be repaired` : `${seekIndex.needsRepairCount} MP3 file(s) need a seek index repair (off by up to ${drift}s)`
      state.chapters = { ...keep, result: 'needs-review', reason, current: kind, source, seekIndex: { files: seekIndex.needsRepairCount, maxDrift: drift } }
      if (state.dryRun) state.chapters.would = 'would need review: MP3 files need a seek index repair'
      this.log(state, 'chapters', `not snapped: ${why}`)
      return this.finish(state, 'needs-review', `chapters: ${why}`)
    }

    // analysis (resumable): snap, then the speech check
    let analysis = await this.store.readAnalysis(libraryItem.id)
    if (!analysis || analysis.fingerprint !== fingerprint || analysis.sourceHash !== sourceHash) {
      const slot = this.snapRunner.acquire(libraryItem.id, 'pipeline')
      if (!slot.ok) {
        this.queued(state, 'chapters', 'waiting for a chapter snap slot', this.timing.snapBusyMs)
        return this.save(state)
      }
      let snap
      try {
        snap = await this.runSnapRounds({ libraryItemId: libraryItem.id, timeline, T, chapters: proposedInput, itemChapters: media.chapters, check, signal: this.runAbort?.signal ?? null })
      } catch (error) {
        if (error.code === 'ALL_FAILED' || error instanceof chapterSnap.SnapInputError) {
          state.chapters = { ...keep, result: 'needs-review', reason: error.code === 'ALL_FAILED' ? 'silence-detection-failed' : 'invalid-chapters', current: kind, source }
          if (state.dryRun) state.chapters.would = `would need review: ${state.chapters.reason}`
          return this.finish(state, 'needs-review', `chapters: ${state.chapters.reason}`)
        }
        throw error
      } finally {
        slot.release()
      }
      check()
      analysis = { fingerprint, sourceHash, source, kind, extra, snap, speech: {}, speechTries: 0, createdAt: this.now() }
      await this.store.saveAnalysis(libraryItem.id, analysis)
    }

    const evaluateAndFinish = async (speechNote) => {
      check()
      // placeholder titles offset against the spoken numbers: titles from the speech (confident ones only; the rest
      // are suggestions in the review)
      const { snap: merged, retitle, suggested } = chapterPlan.applyRetitle(this.mergeSpeech(analysis.snap, analysis.speech, analysis.placed), T)
      const evaluation = chapterPlan.evaluatePolicy({ source: source.kind, snap: merged, extra: [...extra, ...(speechNote ? [speechNote] : [])] })
      const proposed = plainChapters(merged.proposedChapters)
      const forReview = suggested ? plainChapters(suggested) : proposed
      const summary = chapterPlan.summarizeFailing(evaluation)
      const retitled = retitle ? { offset: retitle.offset, ...(retitle.kind ? { kind: retitle.kind } : {}), titles: retitle.rows.filter((r) => r.confident).length, suggested: retitle.rows.filter((r) => !r.confident).length } : null
      // headings the narrator does not read: how many starts the chapter gap confirmed, and the headings read in their
      // place (offered in the chapter editor and the review, never applied)
      const unspoken = evaluation.headingsUnspoken ? { ...evaluation.headingsUnspoken, spokenTitles: evaluation.spokenTitles.length } : null
      const base = { ...keep, current: kind, source, diffSec: source.diffSec ?? null, count: proposed.length, failing: evaluation.failing, blockers: evaluation.blockers, ...(retitled ? { retitled } : {}), ...(unspoken ? { headingsUnspoken: unspoken } : {}), ...(evaluation.creditsConfirmed ? { creditsConfirmed: evaluation.creditsConfirmed } : {}), ...(evaluation.headingsByNumber ? { headingsByNumber: evaluation.headingsByNumber } : {}) }
      if (evaluation.partStarts) this.log(state, 'chapters', `a part and a chapter share one start: ${evaluation.partStarts.length} starts confirmed (${[...new Set(evaluation.partStarts.map((p) => p.why))].join(', ')})`)
      if (unspoken) this.log(state, 'chapters', `headings not read by the narrator: ${unspoken.confirmed} starts confirmed by the chapter gap (${unspoken.families.map((f) => `"${f.key}"`).join(', ')})${unspoken.spokenTitles ? `; ${unspoken.spokenTitles} spoken headings offered as titles` : ''}`)
      if (evaluation.creditsConfirmed) this.log(state, 'chapters', `front or back matter: ${evaluation.creditsConfirmed} starts confirmed by the closing credits heard right at them`)
      if (retitled?.kind === 'labels') this.log(state, 'chapters', `titles from the speech: the chapters were named after their files; ${retitled.titles} named after the heading heard at their start`)
      else if (retitled) this.log(state, 'chapters', `titles from the speech: ${retitled.offset === null ? 'the list numbers differ from the spoken ones for a stretch of starts' : retitled.offset ? `the list numbers are ${retitled.offset} ahead of the spoken ones` : 'closing credits or back matter at the end of the list'}; ${retitled.titles} titles changed, ${retitled.suggested} suggested for review`)
      if (evaluation.headingsByNumber) this.log(state, 'chapters', `numbers heard that differ from the titles, explained by the neighbouring starts: ${evaluation.headingsByNumber.confirmed} starts confirmed (${Object.entries(evaluation.headingsByNumber.why).map(([w, n]) => `${n} ${w}`).join(', ')})`)
      this.log(state, 'chapters', `${evaluation.apply ? 'passes' : 'fails'} the apply policy (${merged.chapters.length} chapters, moved ${merged.stats?.moved ?? '?'}${summary ? `; ${summary}` : ''})`)

      if (!evaluation.apply) {
        // no global blocker: the chapters that passed are applied, the flagged ones keep their source start for review
        const flagged = new Set(evaluation.failing.map((f) => f.index))
        let partial = null
        let applied = null
        if (!evaluation.blockers.length && merged.chapters.some((c) => c.index > 0 && !flagged.has(c.index))) {
          const starts = merged.chapters.map((c) => (flagged.has(c.index) ? c.originalStart : c.proposedStart))
          partial = proposed.map((c, i) => ({ title: c.title, start: starts[i], end: i + 1 < starts.length ? starts[i + 1] : c.end }))
          if (!state.dryRun && !chapterPlan.chaptersEqual(partial, current)) {
            applied = await this.applyProposal(state, libraryItem.id, partial, { fingerprint, source: source.kind === 'scanner' ? 'scanner-check' : `audible:${source.kind}`, reason: 'auto-partial', auto: true })
            if (applied.blocked) throw new StepSuperseded(applied.blocked)
            if (applied.changedAudio) {
              await this.store.removeAnalysis(libraryItem.id).catch(() => {})
              state.chapters = { ...keep, result: null }
              this.queued(state, 'chapters', 'the audio changed during the analysis, analysing again')
              return this.save(state)
            }
          }
        }
        check()
        // every chapter passed, only the near Audible list holds it back (never applied on its own): a spot check for
        // the owner, not a problem. currentHash ties it to the chapters it would replace (item health)
        const spot = partial ? null : chapterPlan.spotCheck(source, evaluation)
        if (spot) spot.currentHash = chapterPlan.chaptersHash(current)
        await this.store.saveProposal(libraryItem.id, { libraryItemId: libraryItem.id, createdAt: this.now(), dryRun: !!state.dryRun, fingerprint, source, diffSec: source.diffSec ?? null, snap: merged, failing: evaluation.failing, blockers: evaluation.blockers, proposedChapters: forReview, currentChapters: applied ? partial : current, ...(retitled ? { retitled } : {}), ...(evaluation.spokenTitles.length ? { spokenTitles: evaluation.spokenTitles } : {}), ...(spot ? { spotCheck: spot } : {}) })
        await this.store.removeAnalysis(libraryItem.id).catch(() => {})
        if (spot) {
          const off = spot.diffSec !== null ? `${Math.round(spot.diffSec * 10) / 10}s` : 'a little'
          const text = `spot check: all ${proposed.length} chapter starts checked; the Audible list runs ${off} off the audio, so it is not applied without you`
          state.chapters = { ...base, result: 'needs-review', reason: 'spot-check', spotCheck: spot }
          if (state.dryRun) state.chapters.would = `would wait for a spot check (Audible list ${off} off the audio, every start checked)`
          this.log(state, 'chapters', text)
          return this.finish(state, 'needs-review', `chapters: ${text}`)
        }
        if (!partial) {
          state.chapters = { ...base, result: 'needs-review', reason: summary }
          if (state.dryRun) state.chapters.would = `would need review: ${summary}`
          return this.finish(state, 'needs-review', `chapters: ${summary}`)
        }
        const counts = { applied: proposed.length - flagged.size, flagged: flagged.size }
        state.chapters = { ...base, result: 'needs-review', reason: summary, partial: counts, ...(applied ? { appliedHash: applied.appliedHash, backup: applied.backup } : {}) }
        if (state.dryRun) state.chapters.would = `would apply ${counts.applied} chapters, ${counts.flagged} wait for review`
        else this.log(state, 'chapters', `applied ${counts.applied} chapters${applied ? ` (backup ${applied.backup})` : ' (already in place)'}, ${counts.flagged} wait for review`)
        return this.finish(state, 'needs-review', `chapters: ${counts.applied} applied, ${counts.flagged} need review (${summary})`)
      }
      if (chapterPlan.chaptersEqual(proposed, current)) {
        await this.store.removeAnalysis(libraryItem.id).catch(() => {})
        // the chapters passed the whole check: recognised as the pipeline's from now on (item health, later runs)
        state.chapters = { ...base, result: 'kept', reason: 'already-correct', ...(state.dryRun ? {} : { appliedHash: chapterPlan.chaptersHash(current) }) }
        if (state.dryRun) state.chapters.would = 'would keep the chapters (already correct)'
        this.log(state, 'chapters', 'kept: the chapters are already correct')
        return this.advance(state, settings, 'chapters')
      }
      if (state.dryRun) {
        await this.store.removeAnalysis(libraryItem.id).catch(() => {})
        state.chapters = { ...base, result: 'would-apply', would: `would apply ${proposed.length} chapters` }
        return this.advance(state, settings, 'chapters')
      }
      const applied = await this.applyProposal(state, libraryItem.id, proposed, { fingerprint, source: source.kind === 'scanner' ? 'scanner-check' : `audible:${source.kind}`, reason: 'auto', auto: true })
      // the analysis is kept until here, so a step run again after a settings change does not analyse again
      if (applied.blocked) throw new StepSuperseded(applied.blocked)
      await this.store.removeAnalysis(libraryItem.id).catch(() => {})
      if (applied.changedAudio) {
        state.chapters = { ...keep, result: null }
        this.queued(state, 'chapters', 'the audio changed during the analysis, analysing again')
        return this.save(state)
      }
      state.chapters = { ...base, result: 'applied', appliedHash: applied.appliedHash, backup: applied.backup, applied: true }
      this.log(state, 'chapters', `applied ${proposed.length} chapters (backup ${applied.backup})`)
      return this.advance(state, settings, 'chapters')
    }

    if (!this.speechClient.isConfigured()) {
      // the pipeline never applies chapters without a speech check
      return evaluateAndFinish('speech-check-unavailable')
    }
    // chapterbot did not answer: try again later. Only failed requests count as tries (never a time limit), and while
    // chapterbot reports itself healthy the step keeps retrying at the last backoff instead of giving up
    const retryLater = async (what, busy) => {
      analysis.speechTries = (analysis.speechTries || 0) + 1
      await this.store.saveAnalysis(libraryItem.id, analysis)
      const backoff = this.timing.speechBackoffMs
      const healthy = typeof this.speechClient.advertisedFeatures === 'function' && this.speechClient.advertisedFeatures().length > 0
      if (analysis.speechTries > backoff.length && !healthy) {
        this.log(state, 'chapters', `speech check unavailable after ${analysis.speechTries} tries, ${what}`)
        return evaluateAndFinish('speech-check-unavailable')
      }
      const wait = backoff[Math.min(analysis.speechTries, backoff.length) - 1]
      const of = analysis.speechTries > backoff.length ? 'chapterbot is up, retrying' : `retry ${analysis.speechTries} of ${backoff.length}`
      this.log(state, 'chapters', `chapterbot ${busy ? 'busy' : 'unavailable'}: ${what}, retry ${analysis.speechTries} in ${Math.round(wait / 1000)}s`)
      this.queued(state, 'chapters', `chapterbot busy, speech check ${of}`, wait)
      return this.save(state)
    }
    const { busy, unchecked, progress } = await this.runSpeechCheck({
      snap: analysis.snap,
      timeline,
      speech: analysis.speech,
      bookTitle: libraryItem.media?.title || libraryItem.title || '',
      onChunk: () => {
        check()
        return this.store.saveAnalysis(libraryItem.id, analysis)
      },
      check,
      signal: this.runAbort?.signal ?? null
    })
    // chapterbot answered: the failed tries before no longer count
    if (progress) analysis.speechTries = 0
    if (unchecked.length) return retryLater(`${unchecked.length} chapters not speech checked`, busy)
    if (!analysis.placed) {
      // headings found away from their proposed starts: onto the pause before them (a little silence detection)
      const placed = await this.placeLocated({ snap: analysis.snap, speech: analysis.speech, timeline, T, signal: this.runAbort?.signal ?? null })
      check()
      analysis.placed = placed
      await this.store.saveAnalysis(libraryItem.id, analysis)
      const entries = Object.values(placed)
      const located = entries.filter((p) => p.reason === chapterSnap.REASONS.HEADING_LOCATED).length
      const aligned = entries.filter((p) => p.reason === chapterSnap.REASONS.ALIGNED_TO_HEADINGS).length
      const within = entries.length - located - aligned
      if (entries.length) this.log(state, 'chapters', `speech check: ${located} starts put on the pause before their heading, ${aligned} placed from the headings around them${within ? `, ${within} moved within their pause` : ''}`)
    }
    if (!analysis.rechecked) {
      const { rechecked, confirmed, failed } = await this.runHeadingRecheck({ snap: analysis.snap, timeline, speech: analysis.speech, placed: analysis.placed, T, check, signal: this.runAbort?.signal ?? null })
      if (failed) return retryLater('the second listen did not finish', true)
      analysis.rechecked = true
      await this.store.saveAnalysis(libraryItem.id, analysis)
      if (rechecked) this.log(state, 'chapters', `listened again closer to the speech at ${rechecked} starts without a heading: ${confirmed} heard one`)
    }
    return evaluateAndFinish(null)
  }

  /**
   * Back up the current chapters and apply new ones, inside the library lock. Re-checks the audio fingerprint first:
   * a book whose audio changed since the analysis is not touched.
   *
   * @param {Object} state
   * @param {string} libraryItemId
   * @param {{title: string, start: number, end: number}[]} chapters
   * @param {{fingerprint: string|null, source: string, reason: string, auto?: boolean, expectChapters?: Object[]|null, mine?: boolean}} opts
   *   auto: the pipeline writes on its own (re-checks dismissal and the library mode, see writeBlocked);
   *   expectChapters: refuse (409) when the item's chapters are no longer these;
   *   mine: the chapters count as the pipeline's (pendingHash is saved before the write, so a crash cannot lose it)
   * @returns {Promise<{changedAudio?: boolean, blocked?: string, appliedHash?: string, backup?: string, updated?: boolean}>}
   */
  async applyProposal(state, libraryItemId, chapters, { fingerprint, source, reason, auto = false, expectChapters = null, mine = true }) {
    return this.getLibraryScanner().runWithLibraryLock(state.libraryId, async () => {
      if (auto) {
        const blocked = await this.writeBlocked(state)
        if (blocked) return { blocked }
      }
      const fresh = await Database.libraryItemModel.getExpandedById(libraryItemId)
      if (!fresh?.media) throw new PipelineError(404, 'The library item no longer exists')
      if (fingerprint && chapterPlan.audioFingerprint(fresh.media.includedAudioFiles) !== fingerprint) return { changedAudio: true }
      if (expectChapters && !chapterPlan.chaptersEqual(plainChapters(fresh.media.chapters), plainChapters(expectChapters))) {
        throw new PipelineError(409, 'The chapters changed since the proposal was made; open the review to see them')
      }
      if (mine) {
        state.chapters = { ...(state.chapters || {}), pendingHash: chapterPlan.chaptersHash(plainChapters(chapters)) }
        await this.save(state)
      }
      const backup = await this.store.writeBackup(libraryItemId, { chapters: plainChapters(fresh.media.chapters), source, reason }, new Date(this.now()))
      const { updated } = await applyChapters(fresh, chapters)
      return { appliedHash: chapterPlan.chaptersHash(plainChapters(fresh.media.chapters)), backup, updated }
    })
  }

  //
  // Step 5: EPUB
  //

  async stepEpub(state, libraryItem, library, settings) {
    const hasEbook = !!libraryItem.media.ebookFile || (libraryItem.libraryFiles || []).some((lf) => lf.fileType === 'ebook')
    if (hasEbook) {
      state.epub = { result: 'skipped', reason: 'has-ebook' }
      return this.finish(state, 'done', this.doneReason(state))
    }
    if (!this.epubManager.isConfigured) {
      state.epub = { result: 'skipped', reason: 'chapterbot-not-configured' }
      return this.finish(state, 'done', this.doneReason(state))
    }
    if (state.dryRun) {
      state.epub = { result: 'would', would: 'would build an EPUB' }
      return this.finish(state, 'done', this.doneReason(state))
    }
    // dismissed while the item was being loaded: start nothing
    if (this.states.get(state.libraryItemId) !== state) return
    // Hours of transcription each: the pipeline starts EPUBs only in the library's quiet hours (one running at the end
    // of them finishes); EPUBs a person asks for start at once (ChapterbotEpubManager.start)
    const now = new Date(this.now())
    if (!inSweepWindow(settings, now)) {
      // a new night: chapterbot-busy retries start again
      state.epub = { result: 'queued' }
      this.queued(state, 'epub', `waiting for tonight's window (${settings.sweepStart}-${settings.sweepEnd})`, msToSweepStart(settings, now))
      return this.save(state)
    }
    state.epub = { ...(state.epub || {}), result: 'starting' }
    let job
    try {
      job = await this.epubManager.start(libraryItem, null, { origin: 'pipeline' })
    } catch (error) {
      if (error instanceof ChapterbotEpubManager.EpubJobError && error.status === 429) {
        const tries = (state.epub.tries || 0) + 1
        const backoff = this.timing.epubBackoffMs
        if (tries > backoff.length) {
          state.epub = { result: 'failed', reason: 'chapterbot busy' }
          return this.finish(state, 'failed', 'EPUB: chapterbot stayed busy')
        }
        state.epub = { result: 'queued', tries }
        this.queued(state, 'epub', `chapterbot busy, EPUB retry ${tries} of ${backoff.length}`, backoff[tries - 1])
        return this.save(state)
      }
      if (error instanceof ChapterbotEpubManager.EpubJobError && error.status === 409 && error.jobId) {
        // someone started one for this book: follow it
        state.epub = { result: 'running', jobId: error.jobId, external: true }
        state.status = 'epub'
        state.reason = 'EPUB job running'
        return this.save(state)
      }
      state.epub = { result: 'failed', reason: error.message }
      return this.finish(state, 'failed', `EPUB: ${error.message}`)
    }
    state.epub = { result: 'running', jobId: job.jobId }
    state.status = 'epub'
    state.reason = 'EPUB job running'
    this.log(state, 'epub', `started EPUB job ${job.jobId}`)
    return this.save(state)
  }

  /**
   * ChapterbotEpubManager 'ended': the job of a state finished.
   *
   * @param {Object} job - toJSON record
   */
  async onEpubEnded(job) {
    const state = this.states.get(job?.libraryItemId)
    if (!state || state.status !== 'epub' || state.epub?.result !== 'running' || state.epub.jobId !== job.jobId) return
    if (job.status === 'done') {
      state.epub = { ...state.epub, result: 'done', fileName: job.fileName }
      await this.finish(state, 'done', this.doneReason(state))
    } else {
      state.epub = { ...state.epub, result: job.status, reason: job.error || job.status }
      await this.finish(state, 'failed', `EPUB ${job.status}${job.error ? `: ${job.error}` : ''}`)
    }
    this.kick()
  }

  //
  // Review
  //

  /**
   * Approve the chapter proposal (optionally edited), apply it and continue with the EPUB step.
   *
   * @param {string} libraryItemId
   * @param {Object[]} [chapters] - edited chapters, the same shape as POST /api/items/:id/chapters
   * @returns {Promise<Object>} state
   * @throws {PipelineError}
   */
  async approve(libraryItemId, chapters) {
    this.assertEnabled()
    const state = this.states.get(libraryItemId)
    if (!state || state.status !== 'needs-review' || state.chapters?.result !== 'needs-review') throw new PipelineError(409, 'There is no chapter proposal waiting for review')
    if (state.dryRun) throw new PipelineError(409, 'A dry run result cannot be approved; run the item again')
    if (this.current === libraryItemId) throw new PipelineError(409, 'The item is being processed right now')
    const proposal = await this.store.readProposal(libraryItemId)
    if (!proposal) throw new PipelineError(409, 'There is no chapter proposal waiting for review')
    if (chapters !== undefined && chapters !== null && !isValidChapterPayload(chapters)) throw new PipelineError(400, 'Invalid chapters')
    const sent = chapters !== undefined && chapters !== null
    const toApply = (sent ? chapters : proposal.proposedChapters).map((c) => ({ title: c.title, start: c.start, end: c.end }))
    if (!toApply.length) throw new PipelineError(400, 'No chapters')
    // the review editor always sends its chapters: they are edits only when they differ from the proposal
    const edited = sent && !chapterPlan.chaptersEqual(toApply, plainChapters(proposal.proposedChapters))

    const applied = await this.applyProposal(state, libraryItemId, toApply, {
      fingerprint: proposal.fingerprint,
      source: `review:${proposal.source?.kind || 'unknown'}`,
      reason: edited ? 'approved with edits' : 'approved',
      // approving without sending chapters must not overwrite chapters a person changed after the proposal was made
      expectChapters: !sent && Array.isArray(proposal.currentChapters) ? proposal.currentChapters : null,
      mine: !edited
    })
    if (applied.changedAudio) throw new PipelineError(409, 'The audio changed since the analysis; run the item again')
    await this.store.removeProposal(libraryItemId).catch(() => {})
    // chapters edited in the review are a person's: no appliedHash, so a later run treats them as edited by hand
    const { pendingHash, ...chaptersState } = state.chapters || {}
    state.chapters = { ...chaptersState, result: 'approved', edited, count: toApply.length, appliedHash: edited ? null : applied.appliedHash, backup: applied.backup }
    this.log(state, 'review', `approved ${toApply.length} chapters${edited ? ' (edited)' : ''}`)
    const library = await Database.libraryModel.findByPk(state.libraryId)
    await this.advance(state, normalizeAutoPipelineSettings(library?.settings?.autoPipeline), 'chapters')
    this.kick()
    return this.toJSON(state)
  }

  /**
   * Reject the chapter proposal: the current chapters stay. With `continue`, the EPUB step still runs.
   *
   * @param {string} libraryItemId
   * @param {{continue?: boolean}} [opts]
   * @returns {Promise<Object>} state
   */
  async reject(libraryItemId, { continue: cont = false } = {}) {
    this.assertEnabled()
    const state = this.states.get(libraryItemId)
    if (!state || state.status !== 'needs-review' || state.chapters?.result !== 'needs-review') throw new PipelineError(409, 'There is no chapter proposal waiting for review')
    if (this.current === libraryItemId) throw new PipelineError(409, 'The item is being processed right now')
    await this.store.removeProposal(libraryItemId).catch(() => {})
    state.chapters = { ...state.chapters, result: 'rejected' }
    this.log(state, 'review', `rejected the chapter proposal${cont ? ', continuing' : ''}`)
    if (cont && !state.dryRun) {
      const library = await Database.libraryModel.findByPk(state.libraryId)
      const settings = normalizeAutoPipelineSettings(library?.settings?.autoPipeline)
      if (this.nextStep(state, settings, 'chapters') === 'epub') {
        state.epub = { result: 'queued' }
        this.queued(state, 'epub', 'waiting for the EPUB lane')
        await this.save(state)
        this.kick()
        return this.toJSON(state)
      }
    }
    await this.finish(state, 'done', this.doneReason(state))
    return this.toJSON(state)
  }

  async listBackups(libraryItemId) {
    this.assertEnabled()
    return this.store.listBackups(libraryItemId)
  }

  /**
   * Restore a chapter backup (undo). Backs up the current chapters first.
   *
   * @param {import('../models/LibraryItem')} libraryItem
   * @param {string} name
   * @returns {Promise<{restored: string, backup: string, chapters: number}>}
   */
  async restoreBackup(libraryItem, name) {
    this.assertEnabled()
    const backup = await this.store.readBackup(libraryItem.id, name)
    if (!backup) throw new PipelineError(404, 'No such backup')
    if (!isValidChapterPayload(backup.chapters)) throw new PipelineError(400, 'The backup holds no valid chapters')
    if (this.current === libraryItem.id) throw new PipelineError(409, 'The item is being processed right now')
    const result = await this.getLibraryScanner().runWithLibraryLock(libraryItem.libraryId, async () => {
      const fresh = await Database.libraryItemModel.getExpandedById(libraryItem.id)
      if (!fresh?.media) throw new PipelineError(404, 'The library item no longer exists')
      const before = await this.store.writeBackup(libraryItem.id, { chapters: plainChapters(fresh.media.chapters), source: 'restore', reason: `before restoring ${name}` }, new Date(this.now()))
      await applyChapters(
        fresh,
        backup.chapters.map((c) => ({ title: c.title, start: c.start, end: c.end }))
      )
      return { restored: name, backup: before, chapters: backup.chapters.length }
    })
    const state = this.states.get(libraryItem.id)
    if (state && state.chapters) {
      state.chapters = { ...state.chapters, result: 'restored', restoredFrom: name, appliedHash: null, applied: false }
      state.reason = `chapters restored from ${name}`
      await this.save(state)
    }
    Logger.info(`[AutoPipeline] Restored the chapters of "${libraryItem.media?.title}" from ${name} (backup ${result.backup})`)
    return result
  }
}

const manager = new AutoPipelineManager()
module.exports = manager
module.exports.AutoPipelineManager = AutoPipelineManager
module.exports.PipelineError = PipelineError
module.exports.FIX_MIN_CONFIDENCE = FIX_MIN_CONFIDENCE
module.exports.SWEEP_BATCH = SWEEP_BATCH
module.exports.StepSuperseded = StepSuperseded
module.exports.STATUSES = STATUSES
module.exports.ACTIVE_STATUSES = ACTIVE_STATUSES
module.exports.DEFAULT_TIMING = DEFAULT_TIMING
