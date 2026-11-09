const os = require('os')
const Logger = require('../Logger')
const ffmpegHelpers = require('./ffmpegHelpers')
const chapterSnap = require('./chapterSnap')
const chapterReanchor = require('./chapterReanchor')
const chapterbotSpeech = require('./chapterbotSpeech')

/** ffmpeg processes per job */
const POOL = Math.min(3, Math.max(1, Math.floor(os.cpus().length / 2)))
/** snap jobs server-wide (and 1 per library item) */
const MAX_JOBS = 2
const PER_RUN_TIMEOUT_SEC = 30
/** No new segment starts after this. Under nginx's 60 s default proxy timeout. */
const DEADLINE_MS = 45000

/** @type {Map<string, string|null>} libraryItemId -> userId of each running snap */
const runningJobs = new Map()

/**
 * Take a job slot. One snap per library item and one per user, so a single user cannot hold every global slot.
 *
 * @param {string} libraryItemId
 * @param {string} [userId]
 * @returns {{ok: true, release: () => void} | {ok: false, status: number, error: string}}
 */
function acquire(libraryItemId, userId = null) {
  if (runningJobs.has(libraryItemId)) return { ok: false, status: 409, error: 'Snap already running for this item' }
  if (userId && [...runningJobs.values()].includes(userId)) return { ok: false, status: 429, error: 'You already have a chapter snap running, try again when it finishes' }
  if (runningJobs.size >= MAX_JOBS) return { ok: false, status: 429, error: 'Chapter snap busy, try again' }
  runningJobs.set(libraryItemId, userId)
  let released = false
  return {
    ok: true,
    release: () => {
      if (released) return
      released = true
      runningJobs.delete(libraryItemId)
    }
  }
}

function snapError(code, message) {
  const error = new Error(message || code)
  error.code = code
  return error
}

/**
 * Default detector: real ffmpeg silencedetect. Called through the module object so tests can stub it.
 */
function defaultDetect(params) {
  return ffmpegHelpers.detectSilences(params)
}

/**
 * Run detect over the segments with a bounded pool and a deadline.
 *
 * @returns {Promise<{results: Array<{status: string, lines?: string[], error?: string}>, ffmpegCalls: number}>}
 */
async function runPool({ segments, timeline, options, detect, signal, deadlineMs, pool, now }) {
  const startedAt = now()
  const results = new Array(segments.length).fill(null).map(() => ({ status: 'skipped' }))
  const trackByIndex = new Map(timeline.map((track) => [track.index, track]))
  let next = 0
  let ffmpegCalls = 0

  async function worker() {
    while (true) {
      if (signal?.aborted) return
      if (next >= segments.length) return
      const elapsed = now() - startedAt
      if (elapsed >= deadlineMs) return
      const k = next++
      const seg = segments[k]
      const track = trackByIndex.get(seg.trackIndex)
      // A run that starts just before the deadline still finishes well before a 60 s proxy timeout
      const remainingSec = Math.max(0, (deadlineMs - elapsed) / 1000)
      const timeoutSec = Math.min(PER_RUN_TIMEOUT_SEC, Math.max(5, Math.ceil(remainingSec) + 10))
      ffmpegCalls++
      try {
        const { lines } = await detect({
          path: track.path,
          startSec: seg.localStart,
          durationSec: seg.localDur,
          noiseDb: options.noiseDb,
          minSilenceSec: seg.detectMinSilenceSec ?? options.minSilenceSec,
          timeoutSec,
          signal
        })
        results[k] = { status: 'ok', lines: Array.isArray(lines) ? lines : [] }
      } catch (error) {
        if (signal?.aborted) return
        results[k] = { status: 'failed', error: error?.message || String(error) }
      }
    }
  }

  const workers = []
  for (let w = 0; w < Math.min(pool, segments.length); w++) workers.push(worker())
  await Promise.all(workers)
  if (signal?.aborted) throw snapError('SNAP_ABORTED', 'Chapter snap aborted')
  return { results, ffmpegCalls }
}

/**
 * (Re-anchor) -> plan -> detect pool -> snap -> order -> verifier seam -> (located starts onto their pauses) -> response.
 * Never saves anything.
 *
 * @param {Object} params
 * @param {string} params.libraryItemId
 * @param {import('./chapterSnap').TimelineTrack[]} params.timeline
 * @param {number} params.T
 * @param {import('./chapterSnap').SnapChapterInput[]} params.chapters - validated
 * @param {Object[]} [params.itemChapters] - media.chapters, for title fallback
 * @param {Set<number>|null} params.indexes
 * @param {import('./chapterSnap').SnapOptions} params.options
 * @param {AbortSignal} [params.signal]
 * @param {number} [params.deadlineMs]
 * @param {Function} [params.detect] - injected for tests, defaults to ffmpegHelpers.detectSilences
 * @param {{verify: Function}[]} [params.verifiers] - Whisper seam; sets speech and may lower confidence. A verdict with
 *   `start` (and `headingAt`) is a located heading (chapterLocate): the start moves there when it keeps the order.
 *   verify() returns verdicts ([{index, speech?, confidence?, start?, headingAt?}]) or {verdicts, warnings}
 * @param {number} [params.pool]
 * @param {() => number} [params.now]
 */
async function runSnap({ libraryItemId, timeline, T, chapters, itemChapters = [], indexes = null, options, signal = null, deadlineMs = DEADLINE_MS, detect = defaultDetect, verifiers = [], pool = POOL, now = Date.now }) {
  const startedAt = now()
  const inputStarts = chapters.map((c) => c.start)
  // Reference lists that drift against part files are mapped onto them first (options.reanchor)
  const reanchored = options.reanchor ? chapterReanchor.reanchorStarts(chapters, timeline, T) : null
  const starts = reanchored ? reanchored.starts : inputStarts
  if (reanchored) {
    Logger.info(`[ChapterSnap] Re-anchored "${libraryItemId}" on ${reanchored.anchors.length} part files: ${reanchored.anchors.map((a) => `#${a.index} ${a.from.toFixed(1)}->${a.to.toFixed(1)}`).join(', ')}`)
  }
  const plan = chapterSnap.planSegments(starts, indexes, timeline, T, options)

  Logger.info(`[ChapterSnap] Start "${libraryItemId}": ${chapters.length} chapters, ${plan.segments.length} segments, ${plan.plannedSec.toFixed(1)}s planned, options ${JSON.stringify(options)}`)

  const { results, ffmpegCalls } = await runPool({ segments: plan.segments, timeline, options, detect, signal, deadlineMs, pool, now })

  const warnings = []
  const okResults = []
  let failedSegments = 0
  let skippedSegments = 0
  let analysedSec = 0
  plan.segments.forEach((seg, k) => {
    const result = results[k]
    if (result.status === 'ok') {
      okResults.push({ seg, pauses: chapterSnap.parseSilencedetect(result.lines, seg) })
      analysedSec += seg.localDur
    } else if (result.status === 'failed') {
      failedSegments++
      // ffmpeg's message can contain file paths and diagnostics: log it, never return it to the client
      Logger.warn(`[ChapterSnap] Silence detection failed for "${libraryItemId}" track ${seg.trackIndex} at ${seg.localStart.toFixed(1)}s: ${String(result.error).slice(0, 500)}`)
      warnings.push(`Silence detection failed for track ${seg.trackIndex} at ${seg.localStart.toFixed(1)}s`)
    } else {
      skippedSegments++
    }
  })

  if (plan.segments.length && failedSegments === plan.segments.length) {
    throw snapError('ALL_FAILED', 'Silence detection failed')
  }
  if (skippedSegments) {
    // The retry must send this response's proposedChapters: bounds come from the neighbours' starts in the request,
    // so a retry with the original starts could cross a neighbour that this call already moved
    warnings.push(`Time limit reached: ${skippedSegments} of ${plan.segments.length} segments not analysed. Resend with "chapters" set to this response's proposedChapters and "indexes" set to the chapters marked not-analysed; that response's proposedChapters is then the full list.`)
  }

  const pauses = chapterSnap.toBookPauses(okResults, timeline, options.minSilenceSec)

  const proposals = starts.map((t, i) => {
    let skipReason = null
    if (i > 0) {
      if (indexes && !indexes.has(i)) {
        skipReason = chapterSnap.REASONS.NOT_REQUESTED
      } else {
        const covering = plan.chapterSegments[i].map((id) => results[id].status)
        if (covering.includes('failed')) skipReason = chapterSnap.REASONS.ANALYSIS_FAILED
        else if (covering.includes('skipped')) skipReason = chapterSnap.REASONS.NOT_ANALYSED
      }
    }
    return chapterSnap.snapOne({ index: i, t, pauses, timeline, options, bounds: chapterSnap.boundsFor(starts, i, T), skipReason })
  })

  const { fallback } = chapterSnap.resolveOrder(starts, proposals)
  if (fallback) {
    Logger.error(`[ChapterSnap] Order assertion failed for "${libraryItemId}", returning original starts`)
  }

  // a source list that drifts against the audio: each move is measured against its neighbours' running offset
  chapterSnap.driftExpectations(proposals)
  for (const proposal of proposals) {
    proposal.confidence = chapterSnap.confidenceFor(proposal)
    proposal.speech = null
  }

  // Verifier seam (chapterbot speech check): fills speech and may lower confidence; a located heading moves a start
  const located = []
  for (const verifier of verifiers) {
    // referenceStart: the caller's start (originalStart is the re-anchored one when reanchor applied)
    const snapshot = proposals.map((p) => Object.freeze({ index: p.index, originalStart: p.originalStart, referenceStart: inputStarts[p.index], proposedStart: p.proposedStart, reason: p.reason, confidence: p.confidence, pause: p.pause ? Object.freeze({ ...p.pause }) : null }))
    const outcome = (await verifier.verify({ proposals: Object.freeze(snapshot), timeline, signal })) || []
    if (signal?.aborted) throw snapError('SNAP_ABORTED', 'Chapter snap aborted')
    const verdicts = Array.isArray(outcome) ? outcome : Array.isArray(outcome.verdicts) ? outcome.verdicts : []
    if (!Array.isArray(outcome) && Array.isArray(outcome.warnings)) warnings.push(...outcome.warnings.filter((w) => typeof w === 'string'))
    for (const verdict of verdicts) {
      const proposal = proposals[verdict?.index]
      if (!proposal) continue
      if (verdict.speech !== undefined) proposal.speech = verdict.speech
      if (verdict.confidence !== undefined) proposal.confidence = chapterSnap.lowerConfidence(proposal.confidence, verdict.confidence)
      if (Number.isFinite(verdict.start) && proposal.index > 0) located.push({ proposal, start: verdict.start, headingAt: Number.isFinite(verdict.headingAt) ? verdict.headingAt : verdict.start, predicted: verdict.predicted === true, near: verdict.predictedNear === true, leadIn: verdict.leadIn === true })
    }
  }
  if (located.length) await placeLocated({ located, proposals, starts, timeline, T, options, detect, signal, deadlineMs: Math.max(5000, deadlineMs - (now() - startedAt)), pool, now })
  // a section shorter than its after clip is judged on its own speech, not the next chapter's heading
  if (verifiers.length) {
    const cut = chapterbotSpeech.sectionSpeech(proposals.map((p) => ({ index: p.index, start: p.proposedStart, title: chapterSnap.resolveTitle(chapters[p.index]?.title, itemChapters, p.index), speech: p.speech })))
    for (const p of proposals) if (cut.has(p.index)) p.speech = cut.get(p.index)
  }
  // a start whose own heading opens the speech heard there is confirmed by it, as a located heading is
  const titleAt = (i) => chapterSnap.resolveTitle(chapters[i]?.title, itemChapters, i)
  for (const proposal of proposals) {
    if (proposal.speech && proposal.confidence !== 'high' && chapterSnap.headingConfirmsStart(proposal, titleAt(proposal.index), proposal.index > 0 ? titleAt(proposal.index - 1) : null)) proposal.confidence = 'high'
  }

  // the response reports moves against the caller's starts, not the re-anchored ones
  if (reanchored) {
    for (const proposal of proposals) {
      // the expected move too, so proposedStart - originalStart and expectedDelta stay comparable
      if (Number.isFinite(proposal.expectedDelta)) proposal.expectedDelta += proposal.originalStart - inputStarts[proposal.index]
      proposal.originalStart = inputStarts[proposal.index]
    }
  }

  const complete = failedSegments === 0 && skippedSegments === 0
  const response = chapterSnap.buildResponse({
    libraryItemId,
    T,
    options,
    chapters,
    itemChapters,
    proposals,
    timeline,
    complete,
    stats: {
      segments: plan.segments.length,
      ffmpegCalls,
      failedSegments,
      analysedSec,
      pausesFound: pauses.length,
      elapsedMs: now() - startedAt
    },
    warnings,
    reanchor: reanchored ? { anchors: reanchored.anchors.map((a) => ({ index: a.index, trackIndex: a.trackIndex, from: a.from, to: a.to })) } : null
  })

  const { stats } = response
  Logger.info(`[ChapterSnap] Done "${libraryItemId}" in ${stats.elapsedMs}ms: analysed ${stats.analysedSec}s, moved ${stats.moved}, unchanged ${stats.unchanged}, skipped ${stats.skipped}, complete ${complete}`)
  return response
}

/**
 * Located headings (chapterLocate) onto the pause before the heading word: silence detection on a few seconds around
 * each heading, then the pause that holds the word's time (Whisper often times the first word after a silence up to
 * ~1.5 s early, inside the silence), else the last pause that ends within LOCATE_PAUSE_BEFORE..LOCATE_PAUSE_AFTER of
 * the word, as snap places a start (leadSec before the pause ends). A heading whose start would not change is left
 * with its snap reason.
 * A predicted start (no heading heard, placed from the headings around it) goes to the longest pause that ends within
 * LOCATE_PREDICT_RANGE of the prediction, and is not moved when there is none. A near prediction (`near`) only moves
 * a start that already lies in that pause, to the pause's end (minus leadSec). Without such a pause the transcript's start stays. A start that would
 * not stay between its neighbours is not moved.
 */
const LOCATE_PAUSE_BEFORE = 2.0
const LOCATE_PAUSE_AFTER = 0.4
/** A pause that holds the heading word's time may end at most this long after it */
const LOCATE_HOLDING_MAX = 3
const LOCATE_PREDICT_RANGE = 3
const LOCATE_WINDOW = 4

/** A start at `target` stays between its neighbours (MIN_GAP from each) */
function keepsOrder(proposals, i, target, T) {
  const prev = proposals[i - 1].proposedStart
  const next = i + 1 < proposals.length ? proposals[i + 1].proposedStart : T
  return target > prev + chapterSnap.MIN_GAP - 1e-9 && target < next - chapterSnap.MIN_GAP + 1e-9
}

/** A heading two chapters share is read at most this long after the first one's source start */
const SHARED_HEADING_MAX = 8

/**
 * Two list entries that open with one spoken heading ("Chapter 1, Log Entry, Sol 6." for "Chapter 1" and "Log Entry:
 * Sol 6", 1.3 s apart in the list): the first one's heading is found right after the next chapter's start, so it
 * cannot move onto the pause before it. When there is no pause between them, the snap may have put it on a pause far
 * away (The Martian: 24 s back, onto the silence before the opening credits). The start then goes back to its source
 * start when all of these agree:
 * - the next chapter starts at the heading (at most SLACK after it) and hears the same heading at its own start
 *   (heading heard there, neither late nor early, the same `heard` as this chapter's located speech)
 * - the source start keeps the order and lies before the next start, at most SHARED_HEADING_MAX before the heading
 * - the snap's start is not high confidence and more than SHARED_HEADING_MAX from the heading
 * The start is then on no pause (reason no-pause-in-window): it is where the source list puts it, not confirmed.
 *
 * @returns {number|null} the start, or null
 */
function sharedHeadingStart(proposals, i, headingAt, T) {
  const proposal = proposals[i]
  const next = proposals[i + 1]
  if (!next || !Number.isFinite(headingAt)) return null
  const heard = proposal.speech?.heard
  const ns = next.speech
  if (!heard || !ns || ns.heading !== true || ns.late || ns.early || ns.heard !== heard) return null
  if (next.proposedStart > headingAt + chapterSnap.SLACK) return null
  const ref = proposal.originalStart
  if (!Number.isFinite(ref) || headingAt - ref > SHARED_HEADING_MAX || ref >= headingAt) return null
  // only a start that is not confirmed where it is, and farther from the heading than a start sharing it can be
  if (proposal.confidence === 'high' || Math.abs(headingAt - proposal.proposedStart) <= SHARED_HEADING_MAX) return null
  if (!keepsOrder(proposals, i, ref, T)) return null
  return ref
}

async function placeLocated({ located, proposals, starts, timeline, T, options, detect, signal, deadlineMs, pool, now }) {
  const targets = located.map((l) => l.headingAt)
  const indexes = new Set(targets.map((_, k) => k))
  let pauses = []
  try {
    const windowOptions = { ...options, windowSec: LOCATE_WINDOW, headingLookbackSec: 0 }
    const plan = chapterSnap.planSegments(
      [0, ...targets].map((t, k) => (k === 0 ? 0 : t)),
      new Set([...indexes].map((k) => k + 1)),
      timeline,
      T,
      windowOptions
    )
    const { results } = await runPool({ segments: plan.segments, timeline, options: windowOptions, detect, signal, deadlineMs, pool, now })
    const ok = plan.segments.map((seg, k) => ({ seg, result: results[k] })).filter((x) => x.result.status === 'ok')
    pauses = chapterSnap.toBookPauses(
      ok.map(({ seg, result }) => ({ seg, pauses: chapterSnap.parseSilencedetect(result.lines, seg) })),
      timeline,
      options.minSilenceSec
    )
  } catch (error) {
    Logger.warn(`[ChapterSnap] Pause detection for located headings failed: ${error.message}`)
  }

  for (const { proposal, start, headingAt, predicted, near, leadIn } of located.sort((a, b) => a.proposal.index - b.proposal.index)) {
    let target = start
    let pause = null
    if (predicted) {
      const around = pauses.filter((p) => Math.abs(p.end - headingAt) <= LOCATE_PREDICT_RANGE && !p.endClipped)
      if (!around.length) continue
      pause = around.reduce((best, p) => (p.end - p.start > best.end - best.start ? p : best))
      if (near && !(pause.start - chapterSnap.SLACK <= proposal.proposedStart && proposal.proposedStart <= pause.end + chapterSnap.SLACK)) continue
      target = Math.max(pause.start, pause.end - options.leadSec)
      if (near) {
        // the same silence, so it plays the same: the snap's reason and confidence stay (the prediction adds no doubt)
        if (Math.abs(target - proposal.proposedStart) < 0.05 || !keepsOrder(proposals, proposal.index, target, T)) continue
        proposal.proposedStart = Math.round(target * 1000) / 1000
        proposal.pause = pause
        continue
      }
    } else {
      // a heading read after a spoken lead-in at the start of the file the start sits on: the file start is the chapter
      // start (chapterSnap.fileLeadIn), the pause before the heading is not; the start, its reason and confidence stay
      if (leadIn || chapterSnap.fileLeadIn(proposal, headingAt, timeline) !== null) continue
      const holding = pauses.find((p) => p.start - chapterSnap.SLACK <= headingAt && headingAt <= p.end && p.end - headingAt <= LOCATE_HOLDING_MAX && !p.endClipped)
      const candidates = pauses.filter((p) => p.end >= headingAt - LOCATE_PAUSE_BEFORE && p.end <= headingAt + LOCATE_PAUSE_AFTER && !p.endClipped)
      pause = holding || candidates[candidates.length - 1] || null
      if (pause) target = Math.max(pause.start, pause.end - options.leadSec)
    }
    if (Math.abs(target - proposal.proposedStart) < 0.05) {
      // already there: the heading word follows the pause the snap chose, which confirms that pause as a located one
      // does (a snap move the source list did not predict is no longer in doubt). A prediction keeps the snap's reason.
      if (!predicted && pause && proposal.reason !== chapterSnap.REASONS.HEADING_LOCATED) {
        proposal.reason = chapterSnap.REASONS.HEADING_LOCATED
        proposal.pause = pause
        proposal.confidence = chapterSnap.confidenceFor(proposal)
        if (proposal.speech?.late || proposal.speech?.early) proposal.confidence = chapterSnap.lowerConfidence(proposal.confidence, 'low')
      }
      continue
    }
    const i = proposal.index
    if (!keepsOrder(proposals, i, target, T)) {
      Logger.debug(`[ChapterSnap] Located heading of chapter ${i} at ${headingAt} would break the order, not moved`)
      if (proposal.speech) proposal.speech = { ...proposal.speech, located: false }
      const back = predicted ? null : sharedHeadingStart(proposals, i, headingAt, T)
      if (back !== null) {
        // the snap moved it away from the heading it shares with the next chapter: back to the source start
        proposal.proposedStart = back
        proposal.reason = chapterSnap.REASONS.NO_PAUSE_IN_WINDOW
        proposal.pause = null
        delete proposal.expectedDelta
        proposal.confidence = chapterSnap.confidenceFor(proposal)
      }
      continue
    }
    proposal.proposedStart = Math.round(target * 1000) / 1000
    proposal.reason = predicted ? chapterSnap.REASONS.ALIGNED_TO_HEADINGS : chapterSnap.REASONS.HEADING_LOCATED
    proposal.pause = pause
    proposal.confidence = chapterSnap.confidenceFor(proposal)
    if (proposal.speech?.late || proposal.speech?.early) proposal.confidence = chapterSnap.lowerConfidence(proposal.confidence, 'low')
  }
}

/**
 * placeLocated for a snap response whose speech check ran after the snap (the auto pipeline checks the proposals in
 * chunks, see AutoPipelineManager.runSpeechCheck): the located verdicts move the response's chapters onto the pause
 * before their heading, exactly as runSnap's verifier seam does.
 *
 * @param {Object} params
 * @param {Object[]} params.chapters - snap response chapters (index, originalStart, proposedStart, reason, confidence, pause, speech)
 * @param {{index: number, start: number, headingAt?: number, predicted?: boolean, predictedNear?: boolean}[]} params.verdicts
 * @param {import('./chapterSnap').TimelineTrack[]} params.timeline
 * @param {number} params.T
 * @param {import('./chapterSnap').SnapOptions} params.options
 * @returns {Promise<Map<number, {proposedStart: number, reason: string, confidence: string, pause: Object|null}>>} the
 *   chapters whose start, reason or confidence changed
 */
async function placeLocatedStarts({ chapters, verdicts, timeline, T, options, signal = null, deadlineMs = DEADLINE_MS, detect = defaultDetect, pool = POOL, now = Date.now }) {
  const proposals = chapters.map((c) => ({ index: c.index, originalStart: c.originalStart, proposedStart: c.proposedStart, reason: c.reason, confidence: c.confidence, pause: c.pause ? { ...c.pause } : null, speech: c.speech || null, ...(Number.isFinite(c.expectedDelta) ? { expectedDelta: c.expectedDelta } : {}) }))
  const located = []
  for (const v of verdicts) {
    const proposal = proposals[v?.index]
    if (!proposal || proposal.index === 0 || !Number.isFinite(v.start)) continue
    located.push({ proposal, start: v.start, headingAt: Number.isFinite(v.headingAt) ? v.headingAt : v.start, predicted: v.predicted === true, near: v.predictedNear === true, leadIn: v.leadIn === true })
  }
  const changed = new Map()
  if (!located.length) return changed
  const before = proposals.map((p) => ({ proposedStart: p.proposedStart, reason: p.reason, confidence: p.confidence }))
  await placeLocated({ located, proposals, starts: proposals.map((p) => p.proposedStart), timeline, T, options, detect, signal, deadlineMs, pool, now })
  if (signal?.aborted) throw snapError('SNAP_ABORTED', 'Chapter snap aborted')
  proposals.forEach((p, i) => {
    const b = before[i]
    if (p.proposedStart !== b.proposedStart || p.reason !== b.reason || p.confidence !== b.confidence) {
      changed.set(p.index, { proposedStart: p.proposedStart, reason: p.reason, confidence: p.confidence, pause: p.pause ? { start: p.pause.start, end: p.pause.end, duration: Math.round((p.pause.end - p.pause.start) * 1000) / 1000, startClipped: !!p.pause.startClipped, endClipped: !!p.pause.endClipped, crossesFileBoundary: !!p.pause.crossesFileBoundary } : null })
    }
  })
  return changed
}

module.exports = {
  POOL,
  MAX_JOBS,
  PER_RUN_TIMEOUT_SEC,
  DEADLINE_MS,
  acquire,
  runSnap,
  placeLocatedStarts,
  sharedHeadingStart,
  /** for tests */
  _runningJobs: runningJobs
}
