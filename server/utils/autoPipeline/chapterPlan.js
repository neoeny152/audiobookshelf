/**
 * Auto pipeline chapter planning (pure, no I/O): where the chapters come from, whether they may be replaced, and
 * whether a snapped and speech-checked proposal is good enough to apply without a person looking at it.
 */

const crypto = require('crypto')

/** Starts closer than this compare equal (Audible ms rounding, float noise) */
const EQUAL_TOL_SEC = 0.001
/** Audible runtime vs the audio: aligned within max(ALIGNED_SEC, ALIGNED_FRACTION * T) */
const ALIGNED_SEC = 3
const ALIGNED_FRACTION = 0.0005
/** ...near within NEAR_SEC (usable for a proposal, never applied without review); mismatch beyond */
const NEAR_SEC = 30
/** clearly bad user chapters */
const ONE_CHAPTER_MAX_SEC = 30 * 60
const MAX_AVG_CHAPTER_SEC = 2 * 3600

/**
 * @typedef PlainChapter
 * @property {string} title
 * @property {number} start
 * @property {number} end
 */

function round3(v) {
  return Math.round(v * 1000) / 1000
}

/**
 * Hash of a chapter list (title and millisecond start/end), to recognise chapters the pipeline applied.
 *
 * @param {PlainChapter[]} chapters
 * @returns {string}
 */
function chaptersHash(chapters) {
  const rows = (chapters || []).map((c) => [String(c.title ?? ''), Math.round(Number(c.start) * 1000), Math.round(Number(c.end) * 1000)])
  return crypto.createHash('sha1').update(JSON.stringify(rows)).digest('hex')
}

/**
 * Same titles and starts/ends within tolSec.
 *
 * @param {PlainChapter[]} a
 * @param {PlainChapter[]} b
 * @param {number} [tolSec]
 * @param {{ignoreTitles?: boolean, ignoreEnds?: boolean}} [opts]
 */
function chaptersEqual(a, b, tolSec = EQUAL_TOL_SEC, opts = {}) {
  if (!Array.isArray(a) || !Array.isArray(b) || a.length !== b.length) return false
  return a.every((c, i) => {
    const d = b[i]
    if (!opts.ignoreTitles && String(c.title ?? '') !== String(d.title ?? '')) return false
    if (Math.abs(Number(c.start) - Number(d.start)) > tolSec + 1e-9) return false
    if (!opts.ignoreEnds && Math.abs(Number(c.end) - Number(d.end)) > tolSec + 1e-9) return false
    return true
  })
}

/**
 * Who made the current chapters.
 * - none: no chapters
 * - scanner: what the scanner builds from the audio files (embedded chapters, or one per file)
 * - pipeline: what the pipeline applied (appliedHash)
 * - user: anything else (edited by hand or by a client)
 *
 * @param {PlainChapter[]} current
 * @param {PlainChapter[]} scannerChapters - AudioFileScanner.getBookChaptersFromAudioFiles for the included files
 * @param {string|null} [appliedHash]
 * @returns {'none'|'scanner'|'pipeline'|'user'}
 */
function classifyChapters(current, scannerChapters, appliedHash = null) {
  if (!Array.isArray(current) || !current.length) return 'none'
  if (appliedHash && chaptersHash(current) === appliedHash) return 'pipeline'
  if (Array.isArray(scannerChapters) && scannerChapters.length && chaptersEqual(current, scannerChapters)) return 'scanner'
  return 'user'
}

/**
 * Whether chapters are clearly broken, so even chapters a person made may be replaced (through review).
 *
 * @param {PlainChapter[]} chapters
 * @param {number} duration - book duration in seconds
 * @returns {string|null} why, or null when they look sane
 */
function clearlyBad(chapters, duration) {
  if (!Array.isArray(chapters) || !chapters.length) return 'no-chapters'
  if (chapters.length === 1 && duration > ONE_CHAPTER_MAX_SEC) return 'one-chapter'
  for (let i = 0; i < chapters.length; i++) {
    const c = chapters[i]
    if (!Number.isFinite(c.start) || !Number.isFinite(c.end)) return 'not-a-number'
    if (c.start < 0 || c.end > duration + 1 || c.start > duration) return 'outside-book'
    if (c.end < c.start) return 'negative-length'
    if (i > 0) {
      if (c.start <= chapters[i - 1].start) return 'not-increasing'
      if (c.start < chapters[i - 1].end - 1) return 'overlapping'
    }
  }
  if (duration / chapters.length > MAX_AVG_CHAPTER_SEC) return 'chapters-too-long'
  return null
}

/**
 * Server port of the client's removeBrandingFromAudibleData (src/lib/chapters/chapterEditorUtils.ts): drop Audible's
 * brand intro ("This is Audible") and outro from the chapter times and the runtime.
 *
 * @param {Object} data - audnexus chapters response
 * @returns {Object} a copy
 */
function removeBranding(data) {
  if (!data || !Array.isArray(data.chapters)) return data
  const introDuration = Number(data.brandIntroDurationMs) || 0
  const outroDuration = Number(data.brandOutroDurationMs) || 0
  const chapters = data.chapters.map((chapter, i) => {
    const next = { ...chapter }
    if (next.startOffsetMs < introDuration) {
      // intro overlap on the first chapter(s): whole-second placeholders, as the clients do
      next.startOffsetMs = i * 1000
      next.startOffsetSec = i
    } else {
      // milliseconds kept: the client floors to whole seconds, which put every start up to 1 s early (Peck & Peck's
      // embedded chapters are exactly Audible minus the intro, to the millisecond)
      next.startOffsetMs -= introDuration
      next.startOffsetSec = Math.floor(next.startOffsetMs / 1000)
    }
    return next
  })
  const last = chapters[chapters.length - 1]
  const trimmed = last && last.lengthMs <= outroDuration ? chapters.slice(0, -1) : chapters
  return {
    ...data,
    chapters: trimmed,
    runtimeLengthMs: data.runtimeLengthMs - introDuration - outroDuration,
    runtimeLengthSec: Math.floor((data.runtimeLengthMs - introDuration - outroDuration) / 1000)
  }
}

/**
 * Audible chapters as a book chapter list over [0, T): starts in seconds, strictly increasing, ends at the next start.
 *
 * @param {Object} data - audnexus chapters response (raw or debranded)
 * @param {number} T
 * @returns {PlainChapter[]}
 */
function audibleToChapters(data, T) {
  const out = []
  for (const c of data?.chapters || []) {
    const start = round3(Number(c.startOffsetMs) / 1000)
    if (!Number.isFinite(start) || start < 0 || start >= T) continue
    if (out.length && start <= out[out.length - 1].start) continue
    out.push({ title: typeof c.title === 'string' && c.title.trim() ? c.title.trim() : `Chapter ${out.length + 1}`, start, end: 0 })
  }
  // a first start in the first second is the start of the book
  if (out.length && out[0].start < 1) out[0].start = 0
  out.forEach((c, i) => (c.end = i + 1 < out.length ? out[i + 1].start : round3(T)))
  return out
}

/**
 * Choose the Audible variant (raw or debranded) whose runtime is closest to the audio, and classify it.
 *
 * @param {Object|null} data - audnexus chapters response
 * @param {number} T - audio duration in seconds
 * @returns {{result: 'aligned'|'near'|'mismatch'|'none', variant: string|null, diffSec: number|null, runtimeSec: number|null, isAccurate: boolean|null, chapters: PlainChapter[]}}
 */
function pickAudibleSource(data, T) {
  const none = { result: 'none', variant: null, diffSec: null, runtimeSec: null, isAccurate: null, chapters: [] }
  if (!data || !Array.isArray(data.chapters) || !data.chapters.length || !Number.isFinite(Number(data.runtimeLengthMs))) return none
  const variants = [{ variant: 'raw', data }]
  if ((Number(data.brandIntroDurationMs) || 0) > 0 || (Number(data.brandOutroDurationMs) || 0) > 0) variants.push({ variant: 'debranded', data: removeBranding(data) })
  let best = null
  for (const v of variants) {
    const runtimeSec = Number(v.data.runtimeLengthMs) / 1000
    const diffSec = Math.abs(T - runtimeSec)
    if (!best || diffSec < best.diffSec) best = { ...v, runtimeSec, diffSec }
  }
  const isAccurate = typeof data.isAccurate === 'boolean' ? data.isAccurate : null
  const chapters = audibleToChapters(best.data, T)
  const tol = Math.max(ALIGNED_SEC, ALIGNED_FRACTION * T)
  let result
  if (best.diffSec <= tol && isAccurate !== false) result = 'aligned'
  else if (best.diffSec <= NEAR_SEC) result = 'near'
  else result = 'mismatch'
  if (chapters.length < 1) result = 'mismatch'
  return { result, variant: best.variant, diffSec: round3(best.diffSec), runtimeSec: round3(best.runtimeSec), isAccurate, chapters }
}

/**
 * Audio fingerprint: the sorted ino, size and duration of the included audio files. Changes when a file is added,
 * removed or still being copied.
 *
 * @param {Object[]} audioFiles - media.includedAudioFiles
 * @returns {string}
 */
function audioFingerprint(audioFiles) {
  const rows = (audioFiles || [])
    .filter((af) => af && !af.exclude)
    .map((af) => `${af.ino}:${af.metadata?.size ?? ''}:${Number.isFinite(af.duration) ? af.duration.toFixed(3) : ''}`)
    .sort()
  return crypto.createHash('sha1').update(rows.join('|')).digest('hex')
}

/**
 * Audible's placeholder titles, "Chapter 1" to "Chapter N" from the first entry: they count the intro or prologue, so
 * the book's spoken headings ("Prologue", "Chapter 1", ...) can be one or two behind.
 *
 * @param {{title?: string}[]} chapters
 * @returns {boolean}
 */
function hasPlaceholderTitles(chapters) {
  return chapters.length > 2 && chapters.every((c, i) => placeholderNumber(c.title) === i + 1)
}

/** "Chapter 3", "Chapter 03", "3", "003": the number of a title that is only a number (with or without "Chapter") */
const PLACEHOLDER_TITLE_RE = /^\s*(?:chapter\s*)?0*(\d{1,4})\s*$/i

/**
 * @param {string} title
 * @returns {number|null}
 */
function placeholderNumber(title) {
  const m = typeof title === 'string' ? title.match(PLACEHOLDER_TITLE_RE) : null
  return m ? Number(m[1]) : null
}

/** Front matter before the first numbered chapter is at most this long (credits, dedication, epigraph) */
const FRONT_MATTER_MAX_SEC = 5 * 60
/** Heard numbers that agree on one offset: at least this share of the heard numbers, and of all the chapters, half */
const RETITLE_MIN_AGREE = 0.9
/** Spoken credits, at the start of a section or at its end (the next start's before clip) */
const CREDITS_RE = /\b(read by|narrated by|performed by|produced by|production|copyright|this has been|you('ve| have) been listening|available in print|audible studios)\b/i
/** Back matter, in the first words of a section */
const BACK_MATTER = [
  { re: /\bafterword\b/i, title: 'Afterword' },
  { re: /\b(author'?s note|a note from the author)\b/i, title: "Author's Note" },
  { re: /\backnowledge?ments?\b/i, title: 'Acknowledgments' },
  { re: /\b(interview|in conversation|conversation (with|between)|bonus)\b/i, title: 'Bonus Material' }
]
const BACK_MATTER_LEAD_WORDS = 15

/** The chapter number the speech check heard at a start ("Chapter 12", also a bare "Twelve." read out alone) */
function heardNumber(c) {
  const s = c?.speech
  if (!s || s.late || s.early || typeof s.heard !== 'string') return null
  const m = s.heard.match(/^Chapter (\d+)$/)
  return m ? Number(m[1]) : null
}

function leadWords(text, n) {
  return String(text || '')
    .split(/\s+/)
    .filter(Boolean)
    .slice(0, n)
    .join(' ')
}

/**
 * Titles from the spoken headings, for placeholder titles ("Chapter 1".."Chapter N" or "1".."N" by position) whose
 * numbers are consistently offset against what the narrator says. Audible (and the m4b copied from it) often counts
 * the opening credits and front matter as chapters: in Peck & Peck "Chapter 3" is where the narrator says "One.".
 *
 * Only when the heard numbers agree on one offset k = position - spoken number (k != 0) at RETITLE_MIN_AGREE of the
 * starts where a number was heard, and at half the chapters or more. Then, per chapter:
 * - heard number on the offset: "Chapter n" (confident, 'heard')
 * - heard number off the offset: suggestion only ('heard-disagrees'; a start or a title is wrong there)
 * - nothing heard between two starts on the offset: renumbered by the offset (confident, 'renumbered'; the start
 *   itself is still unconfirmed, see evaluatePolicy)
 * - before the first numbered chapter with no number left (position - k < 1): front matter. The first section at
 *   0 s is "Opening Credits", other short ones "Front Matter" (confident, 'front-matter'); one longer than
 *   FRONT_MATTER_MAX_SEC may be an unannounced prologue: suggestion only
 * - after the last numbered chapter: "End Credits" when credits are heard at its start or end, a back matter name
 *   when its first words say so (confident, 'back-matter'); otherwise the offset number as a suggestion only
 * - a named heading heard anywhere outside the run ("Prologue", "Epilogue") is used (confident, 'heard')
 *
 * @param {{index: number, title: string, proposedStart?: number, start?: number, speech?: Object}[]} chapters - snap
 *   chapters with speech verdicts, in order
 * @param {number} T - book duration in seconds
 * @returns {{offset: number, rows: {index: number, from: string, to: string, confident: boolean, why: string}[]}|null}
 *   null when the titles are not placeholders or the speech does not show one offset
 */
function retitleFromSpeech(chapters, T) {
  if (!Array.isArray(chapters) || !hasPlaceholderTitles(chapters)) return null
  const obs = []
  chapters.forEach((c, i) => {
    const n = i > 0 ? heardNumber(c) : null
    if (n) obs.push({ i, k: i + 1 - n })
  })
  if (obs.length < 3) return null
  const counts = new Map()
  for (const o of obs) counts.set(o.k, (counts.get(o.k) || 0) + 1)
  let k = null
  let best = 0
  for (const [key, n] of counts) {
    if (n > best) {
      best = n
      k = key
    }
  }
  if (k === 0 || best < RETITLE_MIN_AGREE * obs.length || best * 2 < chapters.length - 1) return null

  const agree = obs.filter((o) => o.k === k)
  const first = agree[0].i
  const last = agree[agree.length - 1].i
  const startOf = (c) => Number(c.proposedStart ?? c.start)
  const endOf = (i) => (i + 1 < chapters.length ? startOf(chapters[i + 1]) : T)
  const heardAt = new Map(obs.map((o) => [o.i, o.k]))
  const rows = []
  const add = (i, to, confident, why) => {
    if (to !== chapters[i].title) rows.push({ index: chapters[i].index ?? i, from: chapters[i].title, to, confident, why })
  }

  for (let i = 0; i < chapters.length; i++) {
    const c = chapters[i]
    const n = i + 1 - k
    const named = c.speech && !c.speech.late && !c.speech.early && typeof c.speech.heard === 'string' && !heardNumber(c) ? c.speech.heard : null
    if (heardAt.has(i)) {
      const spoken = i + 1 - heardAt.get(i)
      if (heardAt.get(i) === k) add(i, `Chapter ${spoken}`, true, 'heard')
      else add(i, `Chapter ${spoken}`, false, 'heard-disagrees')
      continue
    }
    if (i > first && i < last) {
      // between two starts on the offset; both nearest heard numbers have to be on it
      let p = i - 1
      while (p > first && !heardAt.has(p)) p--
      let q = i + 1
      while (q < last && !heardAt.has(q)) q++
      const onOffset = heardAt.get(p) === k && heardAt.get(q) === k
      add(i, named || `Chapter ${n}`, onOffset && !named ? true : !!named, named ? 'heard' : onOffset ? 'renumbered' : 'heard-disagrees')
      continue
    }
    if (named) {
      add(i, named, true, 'heard')
      continue
    }
    if (i < first) {
      if (n >= 1) add(i, `Chapter ${n}`, false, 'renumbered-edge')
      else if (endOf(i) - startOf(c) > FRONT_MATTER_MAX_SEC) add(i, 'Prologue', false, 'front-matter-long')
      else add(i, i === 0 && startOf(c) < 1 ? 'Opening Credits' : 'Front Matter', true, 'front-matter')
      continue
    }
    // after the last numbered chapter
    const next = chapters[i + 1]
    const own = String(c.speech?.after || '')
    const tail = String(next?.speech?.before || '')
    const back = BACK_MATTER.find((b) => b.re.test(leadWords(own, BACK_MATTER_LEAD_WORDS)))
    if (back) add(i, back.title, true, 'back-matter')
    else if (CREDITS_RE.test(own) || CREDITS_RE.test(tail)) add(i, 'End Credits', true, 'back-matter')
    else add(i, `Chapter ${n}`, false, 'renumbered-edge')
  }
  return { offset: k, rows }
}

/** A context clip starts this far before the pause a start sits in, in the previous sentence */
const RECHECK_CONTEXT_SEC = 2.5
/** ...and is this long; the pause has to end within it with room for a heading */
const RECHECK_CLIP_SEC = 12
const RECHECK_HEADING_ROOM_SEC = 3

/**
 * Starts to listen to again with a context clip. Whisper drops a short first word after a second or two of silence:
 * at 24059 s in Peck & Peck a clip from the start gives "After lunch, Howard...", one from 24054 s gives "In fact, I
 * wasn't having sex at all. 36. After lunch". So a start inside a pause where no heading was heard (and none of
 * another chapter either) gets a clip from RECHECK_CONTEXT_SEC before the pause; chapterbotSpeech.textAfterAnchor cuts
 * it after the words the before clip ended with. Front and back matter recognised from the speech are left alone. The
 * start itself never moves.
 *
 * @param {Object} snap - merged snap response with speech (and retitle from applyRetitle)
 * @returns {{index: number, at: number}[]}
 */
function recheckTargets(snap) {
  const out = []
  for (const c of snap?.chapters || []) {
    const s = c.speech
    if (c.index < 1 || !s || s.late || s.early || s.heading === true || s.expected === false || s.heard || s.recheckAt !== undefined) continue
    if (c.retitle && (c.retitle.why === 'front-matter' || c.retitle.why === 'back-matter')) continue
    if (
      String(s.before || '')
        .trim()
        .split(/\s+/).length < 3
    )
      continue
    const pauseStart = Number(c.pause?.start)
    const pauseEnd = Number(c.pause?.end)
    if (!Number.isFinite(pauseStart) || !Number.isFinite(pauseEnd)) continue
    const at = round3(pauseStart - RECHECK_CONTEXT_SEC)
    if (at < 1 || pauseEnd + RECHECK_HEADING_ROOM_SEC > at + RECHECK_CLIP_SEC) continue
    out.push({ index: c.index, at })
  }
  return out
}

/**
 * The speech verdict to keep after a recheck: the recheck's only when it heard a heading (the title's or another one)
 * and is neither LATE nor EARLY; the first verdict otherwise. Marked with recheckAt either way, so it is not
 * rechecked again.
 *
 * @param {Object} first - speech verdict at the start
 * @param {Object|null} recheck - speech verdict at the recheck point
 * @param {number} at
 * @returns {Object}
 */
function acceptRecheck(first, recheck, at) {
  if (recheck && !recheck.late && !recheck.early && (recheck.heading === true || recheck.heard)) return { ...recheck, recheckAt: at }
  return { ...first, recheckAt: at }
}

/**
 * Apply retitleFromSpeech to a merged snap response (a copy): confident titles replace the chapter and proposed
 * titles, the others stay as they are and are marked as suggestions. Each changed chapter gets `retitle`.
 *
 * @param {Object} snap - merged snap response (chapters with speech, proposedChapters)
 * @param {number} T
 * @returns {{snap: Object, retitle: {offset: number, rows: Object[]}|null, suggested: {title: string, start: number, end: number}[]|null}}
 *   suggested: the proposed chapters with the suggestions too, for the review
 */
function applyRetitle(snap, T) {
  const retitle = snap && Array.isArray(snap.chapters) ? retitleFromSpeech(snap.chapters, T) : null
  if (!retitle || !retitle.rows.length) return { snap, retitle: null, suggested: null }
  const out = { ...snap, chapters: snap.chapters.map((c) => ({ ...c })), proposedChapters: (snap.proposedChapters || []).map((c) => ({ ...c })) }
  const suggested = out.proposedChapters.map((c) => ({ ...c }))
  for (const row of retitle.rows) {
    const pos = out.chapters.findIndex((c) => c.index === row.index)
    if (pos < 0) continue
    out.chapters[pos].retitle = { from: row.from, to: row.to, confident: row.confident, why: row.why }
    if (suggested[pos]) suggested[pos].title = row.to
    if (row.confident) {
      out.chapters[pos].title = row.to
      if (out.proposedChapters[pos]) out.proposedChapters[pos].title = row.to
    }
  }
  return { snap: out, retitle, suggested }
}

/**
 * Strict v1 auto-apply policy over a (complete, speech-checked) snap response.
 *
 * Apply only if the source is aligned Audible chapters or a check of scanner chapters, the snap is complete without
 * not-analysed or failed segments, and every chapter after the first is high confidence with a speech check that is
 * neither LATE nor EARLY and heard its heading (or does not expect one). A spoken heading heard where the title's was
 * not ("Chapter 5" at the start of "Chapter 4") is evidence of a wrong start, except with placeholder titles: when
 * most chapters hear a heading right at their start, the starts line up and only the titles differ ('titles-differ',
 * the review offers the heard ones). Chapters retitled from the speech first (applyRetitle) count as heard when their
 * new title is what was heard, or front or back matter recognised from the speech; a renumbered chapter with no
 * heading heard, and a suggested title that was not applied ('title-unconfirmed'), still need a look.
 *
 * @param {Object} params
 * @param {string} params.source - 'aligned' | 'near' | 'scanner'
 * @param {Object} params.snap - merged snap response (chapters with confidence, reason, speech)
 * @param {string[]} [params.extra] - more global blockers (e.g. 'user-edited')
 * @returns {{apply: boolean, blockers: string[], failing: {index: number, why: string[]}[]}}
 */
function evaluatePolicy({ source, snap, extra = [] }) {
  const blockers = [...extra]
  if (source !== 'aligned' && source !== 'scanner') blockers.push(`source-${source}`)
  if (!snap || !Array.isArray(snap.chapters)) return { apply: false, blockers: [...blockers, 'no-snap'], failing: [] }
  if (!snap.complete) blockers.push('snap-incomplete')
  if ((snap.stats?.failedSegments || 0) > 0) blockers.push('analysis-failed')

  const headingAtStart = (c) => !!c.speech?.heard && !c.speech.late && !c.speech.early
  // titles taken from the speech (applyRetitle): the heading the title now names was heard there, or the section is
  // front or back matter recognised from its place and its speech. A renumbered start heard nothing: still unconfirmed
  const retitled = snap.chapters.some((c) => c.retitle)
  const titleFromSpeech = (c) => !!c.retitle?.confident && c.retitle.why !== 'renumbered'
  const titlesDiffer = !retitled && hasPlaceholderTitles(snap.chapters) && snap.chapters.filter((c) => c.index > 0 && headingAtStart(c)).length * 2 >= snap.chapters.length - 1
  if (titlesDiffer) blockers.push('titles-differ')

  const failing = []
  for (const c of snap.chapters) {
    const why = []
    if (c.reason === 'not-analysed') why.push('not-analysed')
    if (c.reason === 'analysis-failed') why.push('analysis-failed')
    if (c.index > 0) {
      if (c.confidence !== 'high') why.push(`confidence-${c.confidence || 'none'}`)
      const s = c.speech
      if (!s) why.push('no-speech-check')
      else {
        if (s.late) why.push('late')
        if (s.early) why.push('early')
        if (!(s.heading === true || s.expected === false || (titlesDiffer && headingAtStart(c)) || titleFromSpeech(c))) why.push('heading-not-heard')
      }
    }
    if (c.speech && c.speech.heard && c.speech.heading === false && !titlesDiffer && !titleFromSpeech(c)) why.push('heard-other-heading')
    if (c.retitle && !c.retitle.confident) why.push('title-unconfirmed')
    if (why.length) failing.push({ index: c.index, why })
  }
  return { apply: !blockers.length && !failing.length, blockers, failing }
}

/**
 * Short text for a needs-review result, e.g. "3 LATE, 1 EARLY, 2 low confidence".
 *
 * @param {{blockers: string[], failing: {why: string[]}[]}} evaluation
 * @returns {string}
 */
function summarizeFailing({ blockers = [], failing = [] }) {
  const counts = new Map()
  const label = {
    late: 'LATE',
    early: 'EARLY',
    'heading-not-heard': 'heading not heard',
    'heard-other-heading': 'other heading heard',
    'no-speech-check': 'not speech checked',
    'not-analysed': 'not analysed',
    'analysis-failed': 'analysis failed',
    'title-unconfirmed': 'title from the speech to confirm',
    'titles-differ': 'the titles differ from the spoken headings (the starts line up; use the heard titles)'
  }
  for (const f of failing) {
    for (const why of f.why) {
      const key = why.startsWith('confidence-') ? `${why.slice(11)} confidence` : label[why] || why
      counts.set(key, (counts.get(key) || 0) + 1)
    }
  }
  const parts = [...blockers.map((b) => label[b] || b), ...[...counts.entries()].map(([k, n]) => `${n} ${k}`)]
  return parts.join(', ')
}

module.exports = {
  EQUAL_TOL_SEC,
  ALIGNED_SEC,
  ALIGNED_FRACTION,
  NEAR_SEC,
  chaptersHash,
  chaptersEqual,
  classifyChapters,
  clearlyBad,
  removeBranding,
  audibleToChapters,
  pickAudibleSource,
  audioFingerprint,
  hasPlaceholderTitles,
  placeholderNumber,
  retitleFromSpeech,
  applyRetitle,
  RECHECK_CLIP_SEC,
  recheckTargets,
  acceptRecheck,
  evaluatePolicy,
  summarizeFailing
}
