/**
 * Speech check of chapter starts that are already snapped (the chapter editor after Snap to audio, and the auto
 * pipeline): what Whisper hears at each start, without analysing the silence again, then a second listen from the
 * sentence before at starts where no heading was heard (Whisper drops a short "36." after a pause), and the title
 * shift the heard headings show (chapterPlan.retitleFromSpeech).
 *
 * Short clips only: no wide heading search (chapterLocate). The sidecar transcribes the clips of a request in
 * parallel when it runs with WORKERS > 1.
 */
const chapterbotClient = require('./chapterbotClient')
const chapterbotSpeech = require('./chapterbotSpeech')
const chapterPlan = require('./autoPipeline/chapterPlan')
const Logger = require('../Logger')

/** Starts per POST /api/items/:id/chapters/speech request (one sidecar call, clips in parallel) */
const MAX_SPEECH_STARTS = 15

/**
 * The second listen (chapterPlan.recheckTargets): a clip from RECHECK_CONTEXT_SEC before the pause, cut after the
 * words the first before clip ended with (chapterbotSpeech.textAfterAnchor). Verdicts are replaced in `speech` only
 * when a heading is heard (chapterPlan.acceptRecheck).
 *
 * @param {Object} params
 * @param {{index: number, title: string, proposedStart: number, pause?: Object, speech?: Object, retitle?: Object}[]} params.chapters
 * @param {Object<string, {speech: Object, confidence?: string|null}>} params.speech - by index, changed in place
 * @param {string[]} params.titles - titles to check against, by index
 * @param {Object[]} params.files - mapped sidecar files
 * @param {Object} [params.client]
 * @param {AbortSignal|null} [params.signal]
 * @param {number} [params.timeoutMs]
 * @param {() => void} [params.check] - throws to stop between batches
 * @param {boolean} [params.listComplete] - titles is the whole list (default), see chapterbotSpeech.atListEnd
 * @returns {Promise<{rechecked: number, confirmed: number, failed: boolean}>}
 */
async function recheckHeadings({ chapters, speech, titles, files, client = chapterbotClient, signal = null, timeoutMs = 600000, check = () => {}, listComplete = true }) {
  const targets = chapterPlan.recheckTargets({ chapters })
  let rechecked = 0
  let confirmed = 0
  let failed = false
  for (let k = 0; k < targets.length; k += MAX_SPEECH_STARTS) {
    check()
    const chunk = targets.slice(k, k + MAX_SPEECH_STARTS)
    let results
    try {
      ;({ results } = await client.verify({ files, starts: chunk.map((t) => t.at), beforeSec: 1, afterSec: chapterPlan.RECHECK_CLIP_SEC, signal, timeoutMs }))
    } catch (error) {
      check()
      Logger.warn(`[ChapterSpeechCheck] Heading recheck stopped: ${error.message}`)
      failed = true
      break
    }
    for (const t of chunk) {
      const r = (results || []).find((x) => Math.abs(x.start - t.at) < 0.001)
      const first = speech[String(t.index)]
      if (!r || !first?.speech) continue
      rechecked++
      const rest = chapterbotSpeech.textAfterAnchor(r.after, first.speech.before)
      // a file label is checked the way its first verdict was: as a pure label, or for the heading left in it
      const c = chapters.find((x) => x.index === t.index)
      const title = !c?.retitle && first.speech.listenedFor ? first.speech.listenedFor : titles[t.index]
      const atEnd = listComplete && chapterbotSpeech.atListEnd(titles, t.index)
      const verdict = rest === null ? null : first.speech.label && !c?.retitle ? chapterbotSpeech.assessLabelSpeech(first.speech.before, rest, { atEnd }) : chapterbotSpeech.assessSpeech(title, first.speech.before, rest, { atEnd })
      const kept = chapterPlan.acceptRecheck(first.speech, verdict, t.at)
      if (kept.heading === true || kept.heard) confirmed++
      speech[String(t.index)] = { ...first, speech: kept }
    }
  }
  return { rechecked, confirmed, failed }
}

/**
 * Validate the chapters of a speech check or retitle request.
 *
 * @param {*} value
 * @param {number} T - book duration
 * @param {{max: number, withSpeech?: boolean}} opts
 * @returns {{index: number, title: string, start: number, pause: {start: number, end: number}|null, speech: Object|null}[]}
 * @throws {Error} with a message for a 400
 */
function validateSpeechChapters(value, T, { max, withSpeech = false }) {
  if (!Array.isArray(value) || !value.length) throw new Error('chapters must be a non-empty array')
  if (value.length > max) throw new Error(`at most ${max} chapters per request`)
  const seen = new Set()
  return value.map((c, i) => {
    if (!c || typeof c !== 'object') throw new Error(`chapters[${i}] is not an object`)
    const index = c.index
    if (!Number.isInteger(index) || index < 0 || index > 100000 || seen.has(index)) throw new Error(`chapters[${i}].index is invalid`)
    seen.add(index)
    const start = Number(c.start)
    if (!Number.isFinite(start) || start < 0 || start > T + 1) throw new Error(`chapters[${i}].start is invalid`)
    const title = typeof c.title === 'string' ? c.title.slice(0, 500) : ''
    let pause = null
    if (c.pause && typeof c.pause === 'object' && Number.isFinite(Number(c.pause.start)) && Number.isFinite(Number(c.pause.end))) {
      pause = { start: Number(c.pause.start), end: Number(c.pause.end) }
    }
    let speech = null
    if (withSpeech && c.speech && typeof c.speech === 'object') {
      const s = c.speech
      const text = (v) => (typeof v === 'string' ? v.slice(0, 1000) : '')
      speech = {
        heading: s.heading === true,
        late: s.late === true,
        early: s.early === true,
        heard: typeof s.heard === 'string' ? s.heard.slice(0, 100) : null,
        expected: s.expected !== false,
        before: text(s.before),
        after: text(s.after),
        // a file label's verdict (chapterbotSpeech.assessLabelSpeech): no title shift, its own unspoken family
        ...(s.label === true ? { label: true } : {})
      }
    }
    // the snap's verdict, for the book-level rules over the whole list (chapterPlan.unspokenHeadings)
    const confidence = ['high', 'medium', 'low', 'none'].includes(c.confidence) ? c.confidence : null
    const delta = Number.isFinite(Number(c.delta)) && c.delta !== null && c.delta !== '' ? Math.max(-3600, Math.min(3600, Number(c.delta))) : null
    return { index, title, start, pause, speech, confidence, delta }
  })
}

/** At most this many titles in a speech check request's whole list */
const MAX_LIST_TITLES = 10000

/**
 * The titles of the whole list a speech check batch belongs to (the request's optional `titles`, by index), with the
 * batch's own titles over them, or null when the request has no usable list: then the list's closing run is not known
 * (chapterbotSpeech.atListEnd) and the batch's titles alone are checked against.
 *
 * @param {*} value - req.body.titles
 * @param {{index: number, title: string}[]} chapters - validated batch (validateSpeechChapters)
 * @returns {string[]|null}
 */
function speechListTitles(value, chapters) {
  if (!Array.isArray(value) || !value.length || value.length > MAX_LIST_TITLES) return null
  if (chapters.some((c) => c.index >= value.length)) return null
  const titles = value.map((t) => (typeof t === 'string' ? t.slice(0, 500) : ''))
  for (const c of chapters) titles[c.index] = c.title
  return titles
}

module.exports = { MAX_SPEECH_STARTS, recheckHeadings, validateSpeechChapters, speechListTitles }
