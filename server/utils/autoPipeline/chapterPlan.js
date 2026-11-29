/**
 * Auto pipeline chapter planning (pure, no I/O): where the chapters come from, whether they may be replaced, and
 * whether a snapped and speech-checked proposal is good enough to apply without a person looking at it.
 */

const crypto = require('crypto')
const chapterbotSpeech = require('../chapterbotSpeech')
const unspokenHeadings = require('./unspokenHeadings')
const headingNumbers = require('./headingNumbers')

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
 * Another edition's chapter list (an Audible runtime that does not fit the audio) only says how finely the book is
 * divided: its times are not this audio's. Starts closer than GROUP_GAP_SEC are one place in the book (a part title or
 * a narrator's name read just before the chapter: "Part 1", "Meg", "Chapter 1" within seconds).
 */
const GROUP_GAP_SEC = 15
/**
 * The current chapters are coarser than the book when that edition has at least COARSE_FACTOR times as many places,
 * i.e. the current chapters are on average at least twice as long as the book's. Editions of the same book differ by a
 * few front/back matter rows and part titles (Full Library: 0.90 to 1.07 times as many); file chapters that are the
 * book's parts or its files have 3 to 12.5 times fewer (Red Rising 4 parts vs 50 chapters).
 */
const COARSE_FACTOR = 2

/**
 * How many places in the book a chapter list marks (starts more than GROUP_GAP_SEC apart count once).
 *
 * @param {{start: number}[]} chapters
 * @returns {number}
 */
function chapterGroups(chapters) {
  let groups = 0
  let last = -Infinity
  for (const c of chapters || []) {
    const start = Number(c.start)
    if (!Number.isFinite(start)) continue
    if (start - last > GROUP_GAP_SEC) groups++
    last = start
  }
  return groups
}

/**
 * Whether a chapter list is much coarser than another edition of the book (see COARSE_FACTOR).
 *
 * @param {number} count - current chapters
 * @param {number} editionGroups - chapterGroups of the other edition's list
 * @returns {boolean}
 */
function coarserThanEdition(count, editionGroups) {
  return count > 0 && editionGroups >= COARSE_FACTOR * count
}

/**
 * The book's own chapters to check when no Audible list fits the audio (another edition, no chapters at Audible, no
 * ASIN). The snap and the speech check confirm or reject every start, exactly as for the files' chapters; who made
 * them only decides whether the result may be applied without review (a person's chapters always go to review, see the
 * 'user-edited' blocker).
 * - the current chapters when they are the files' (scanner) or ones a run checked or applied (pipeline): as before
 * - a person's chapters (user; this step only reaches them forced or clearly bad) when the snap can check them
 * - otherwise the files' chapters (embedded chapters, or one per file) when the snap can check them: the current ones
 *   are missing, one chapter, or broken
 * At least two chapters: a single chapter has no start to check.
 *
 * @param {Object} params
 * @param {'none'|'scanner'|'pipeline'|'user'} params.kind - classifyChapters of the current chapters
 * @param {PlainChapter[]} params.current
 * @param {PlainChapter[]} params.scannerChapters
 * @param {number} params.T - book duration in seconds
 * @returns {{chapters: PlainChapter[], own: 'scanner'|'pipeline'|'user'|'files'}|null} null: the book has no chapters to check
 */
function ownChapters({ kind, current = [], scannerChapters = [], T }) {
  if ((kind === 'scanner' || kind === 'pipeline') && current.length >= 2) return { chapters: current, own: kind }
  if (kind === 'user' && checkable(current, T)) return { chapters: current, own: 'user' }
  if (checkable(scannerChapters, T) && !chaptersEqual(scannerChapters, current)) return { chapters: scannerChapters, own: 'files' }
  return null
}

/**
 * At least two chapters the snap can check: in order, inside the book, not overlapping. Long chapters are checkable
 * (a book's parts: Red Rising's four files are checked like any file chapters; a person's list still goes to review
 * with current-chapters-too-long).
 *
 * @param {PlainChapter[]} chapters
 * @param {number} T
 * @returns {boolean}
 */
function checkable(chapters, T) {
  if (!Array.isArray(chapters) || chapters.length < 2) return false
  const bad = clearlyBad(chapters, T)
  return !bad || bad === 'chapters-too-long'
}

/**
 * Why there is no chapter list to check, in words a person can act on: the Audible side (no ASIN, no chapters there,
 * or another edition's list, how far off) and the book's side (no chapters, one chapter, broken chapters).
 *
 * @param {Object} params
 * @param {string|null} params.asin - the ASIN the chapters were looked up with
 * @param {{kind: string, diffSec?: number|null, runtimeSec?: number|null}|null} params.source - the best Audible lookup
 * @param {PlainChapter[]} params.current
 * @param {PlainChapter[]} params.scannerChapters
 * @param {number} params.T
 * @returns {{why: 'no-asin'|'audible-none'|'other-edition', own: 'none'|'one-chapter'|'bad', text: string}}
 */
function noChapterSource({ asin, source, current = [], scannerChapters = [], T }) {
  let why
  let audible
  if (!asin) {
    why = 'no-asin'
    audible = 'the book has no Audible ASIN to look its chapters up with'
  } else if (!source || source.kind === 'none') {
    why = 'audible-none'
    audible = `Audible has no chapter list for ${asin}`
  } else {
    why = 'other-edition'
    const diff = Number(source.diffSec)
    const runtime = Number(source.runtimeSec)
    const longer = Number.isFinite(runtime) && runtime > T ? 'longer' : 'shorter'
    const off = !Number.isFinite(diff) ? 'off' : diff >= 120 ? `${Math.round(diff / 60)} min ${longer}` : `${Math.round(diff)} s ${longer}`
    audible = `Audible's chapters for ${asin} are for another edition (${off} than this audio)`
  }
  const lists = [current, scannerChapters].filter((l) => Array.isArray(l) && l.length)
  let own
  let book
  if (!lists.length) {
    own = 'none'
    book = 'neither the book nor its files have chapters'
  } else if (lists.every((l) => l.length < 2)) {
    own = 'one-chapter'
    book = 'the book has only one chapter'
  } else {
    own = 'bad'
    const bad = lists.map((l) => (l.length >= 2 ? clearlyBad(l, T) : null)).find((b) => b && b !== 'chapters-too-long')
    book = `the book's own chapters are unusable${bad ? ` (${bad})` : ''}`
  }
  const head = why === 'other-edition' ? 'no chapter list fits this edition' : 'no chapter list'
  return { why, own, text: `${head}: ${audible}, and ${book}` }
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
  { re: /\b(interview|in conversation|conversation (with|between)|bonus)\b/i, title: 'Bonus Material' },
  { re: /\babout the authors?\b/i, title: 'About the Author' },
  // the author's letter after the book ("Dear reader, hey you, was that ending a little out there?")
  { re: /^\W*dear readers?\b/i, title: "Author's Note" }
]
const BACK_MATTER_LEAD_WORDS = 15
/** ...and in the first words of a section of an unshifted list (closingMatterFromSpeech) */
const CLOSING_MATTER_LEAD_WORDS = 4
/**
 * Front matter read out as its name right at the start of a section, as its first word or after one more ("Preface.
 * Every useful person is respectable.", "The introduction."); the speech check only reports chapter, part, prologue,
 * epilogue and interlude headings
 */
const FRONT_MATTER = [
  { re: /^\W*(?:[\w']+\W+)?preface\b/i, title: 'Preface' },
  { re: /^\W*(?:[\w']+\W+)?foreword\b/i, title: 'Foreword' },
  { re: /^\W*(?:[\w']+\W+)?introduction\b/i, title: 'Introduction' },
  { re: /^\W*(?:author'?s note|a note from the author)\b/i, title: "Author's Note" }
]
const FRONT_MATTER_LEAD_WORDS = 6

/** Titles shifted by at most this many positions against the speech are found */
const MAX_TITLE_SHIFT = 5

/**
 * A title in the form the speech check reports headings: "Chapter 3" / "3" / "003" / "Chapter Three: The Rain" /
 * "3. Kaz" -> "Chapter 3", "Part One" -> "Part 1", "Prologue" -> "Prologue"; null for other titles.
 *
 * @param {string} title
 * @returns {string|null}
 */
function titleHeading(title) {
  const n = placeholderNumber(title)
  if (n) return `Chapter ${n}`
  return chapterbotSpeech.heardHeading(String(title || ''))
}

/**
 * Whether the speech at a start confirms a title there: the heading the speech check heard is the title's, or the
 * title's own heading words are heard right at the start (chapterbotSpeech.assessSpeech, so chapter names count too).
 * Never at a LATE or EARLY start.
 *
 * @param {string} title
 * @param {Object} speech - speech verdict with its before and after text
 * @returns {boolean}
 */
function titleHeardIn(title, speech) {
  if (!speech || speech.late || speech.early) return false
  const h = titleHeading(title)
  if (h && speech.heard === h) return true
  if (!speech.after) return false
  const a = chapterbotSpeech.assessSpeech(title, speech.before, speech.after)
  return a.heading && !a.late && !a.early
}

function leadWords(text, n) {
  return String(text || '')
    .split(/\s+/)
    .filter(Boolean)
    .slice(0, n)
    .join(' ')
}

/**
 * Titles from the speech when the chapter list's titles are shifted against what the narrator says, whatever made
 * the list (Audible, the embedded chapters) and whatever the titles look like ("Chapter 3", "3", "Chapter 3: Rain",
 * "3. Kaz", chapter names). Audible and the m4b copied from it often count the opening credits and front matter as
 * chapters: in Peck & Peck "Chapter 3" is where the narrator says "One.", so the titles are shifted by 2.
 *
 * Detection: for every start, the shifts s (|s| <= MAX_TITLE_SHIFT) at which the title of chapter i - s is heard
 * there (titleHeardIn). One shift s != 0 has to explain RETITLE_MIN_AGREE of the starts where any nearby title was
 * heard, at least 3 starts and half the chapters. Then, per chapter:
 * - the shifted title heard: that title (confident, 'heard')
 * - another title or heading heard: suggestion only ('heard-disagrees'; a start or a title is wrong there)
 * - a named heading heard ("Prologue", "Epilogue") that no title explains: that heading outside the confirmed run
 *   (confident, 'heard'), a suggestion inside it; a part heading ("Part 2") counts as nothing heard
 * - the first chapter (never speech checked) takes the shifted title when the second start confirms the shift
 * - nothing heard between two starts on the shift: the shifted title (confident, 'renumbered'; the start itself is
 *   still unconfirmed, see evaluatePolicy)
 * - before the first confirmed start, front matter read out as its name in the first words ("Preface. Every useful
 *   person...", FRONT_MATTER): that name (confident, 'front-matter')
 * - before the first confirmed start, right after a start where a named heading was heard ("Prologue") with nothing
 *   heard at the starts between it and the first confirmed start: the shifted title (confident, 'renumbered', as
 *   between two starts on the shift; the start itself is still unconfirmed)
 * - before the first confirmed start with no title left to shift in: front matter. The first section at 0 s is
 *   "Opening Credits", other short ones "Front Matter" (confident, 'front-matter'); one longer than
 *   FRONT_MATTER_MAX_SEC may be an unannounced prologue: suggestion only
 * - after the last confirmed start: "End Credits" when credits are heard at its start or end, a back matter name when
 *   its first words say so (confident, 'back-matter'); otherwise the shifted title as a suggestion only
 * - a front or back matter title the shift moves to a short section at the edges ("Dedication", "Acknowledgments"):
 *   taken as it is (confident; narrators often do not read these out)
 * - other unconfirmed starts at the edges: the shifted title as a suggestion only ('renumbered-edge'), or the title as
 *   it is, unconfirmed, when no title is left to shift in
 *
 * @param {{index: number, title: string, proposedStart?: number, start?: number, speech?: Object}[]} chapters - snap
 *   chapters with speech verdicts, in order
 * @param {number} T - book duration in seconds
 * @returns {{offset: number, rows: {index: number, from: string, to: string, confident: boolean, why: string}[]}|null}
 *   offset: the shift (the title at chapter i belongs to chapter i + offset); null when the speech shows no shift
 */
function retitleFromSpeech(chapters, T) {
  if (!Array.isArray(chapters) || chapters.length < 3) return null
  const n = chapters.length
  // a file label is matched for the heading left in it ("4 Chapter 2" for "Chapter 2", chapterbotSpeech.fileLabels)
  const titles = chapters.map((c) => String(c.speech?.listenedFor ?? c.title ?? ''))
  // shifts heard at each start; a pure file label names no heading, so its start says nothing about a shift
  const heardShifts = chapters.map((c, i) => {
    const out = new Set()
    if (i === 0 || !c.speech || c.speech.label) return out
    for (let s = -MAX_TITLE_SHIFT; s <= MAX_TITLE_SHIFT; s++) {
      const j = i - s
      if (j >= 0 && j < n && titleHeardIn(titles[j], c.speech)) out.add(s)
    }
    return out
  })
  const informative = heardShifts.filter((set) => set.size).length
  const counts = new Map()
  for (const set of heardShifts) for (const s of set) counts.set(s, (counts.get(s) || 0) + 1)
  let k = null
  let best = 0
  for (const [s, cnt] of counts) {
    if (cnt > best || (cnt === best && Math.abs(s) < Math.abs(k))) {
      best = cnt
      k = s
    }
  }
  if (k === null || k === 0 || best < 3 || best < RETITLE_MIN_AGREE * informative || best * 2 < n - 1) return null
  // the current titles heard at many starts too (repeated names): not a shift
  if ((counts.get(0) || 0) * 2 >= best) return null

  const agree = heardShifts.map((set) => set.has(k))
  const first = agree.indexOf(true)
  const last = agree.lastIndexOf(true)
  const usable = (c) => (c.speech && !c.speech.late && !c.speech.early ? c.speech : null)
  const nothingHeard = (j) => {
    const sp = usable(chapters[j])
    return !heardShifts[j].size && !(sp && sp.heard) && !(sp && FRONT_MATTER.some((f) => f.re.test(leadWords(sp.after, FRONT_MATTER_LEAD_WORDS))))
  }
  // a start before the first one on the shift, after a named heading ("Prologue", "Epilogue - Margot", not a part
  // heading) heard at an earlier start, with nothing heard at the starts in between and up to the first start on the shift
  const namedAnchorBefore = (i) => {
    let p = i - 1
    while (p > 0 && nothingHeard(p)) p--
    const sp = p > 0 ? usable(chapters[p]) : null
    const heard = sp && typeof sp.heard === 'string' ? sp.heard : null
    if (!heard || heardShifts[p].size || /^(Chapter|Part) \d+$/.test(heard)) return false
    for (let q = i + 1; q < first; q++) if (!nothingHeard(q)) return false
    return true
  }
  const startOf = (c) => Number(c.proposedStart ?? c.start)
  const endOf = (i) => (i + 1 < n ? startOf(chapters[i + 1]) : T)
  const shifted = (i) => (i - k >= 0 && i - k < n ? titles[i - k] : null)
  const rows = []
  const add = (i, to, confident, why) => {
    if (to && to !== titles[i]) rows.push({ index: chapters[i].index ?? i, from: titles[i], to, confident, why })
  }

  for (let i = 0; i < n; i++) {
    const c = chapters[i]
    const s = c.speech && !c.speech.late && !c.speech.early ? c.speech : null
    const named = s && typeof s.heard === 'string' && !/^Chapter \d+$/.test(s.heard) ? s.heard : null
    if (agree[i]) {
      add(i, shifted(i), true, 'heard')
      continue
    }
    if (heardShifts[i].size) {
      const other = [...heardShifts[i]].sort((a, b) => Math.abs(a - k) - Math.abs(b - k))[0]
      add(i, titles[i - other], false, 'heard-disagrees')
      continue
    }
    if (s && s.heard && !named) {
      add(i, s.heard, false, 'heard-disagrees')
      continue
    }
    // the shifted title's own heading ("Epilogue - Margot", "PART 7: MATTHEW") heard
    if (named && shifted(i) && titleHeading(shifted(i)) === named) {
      add(i, shifted(i), true, 'heard')
      continue
    }
    // a part heading ("Part 2. Chapter 12") says nothing about the chapter title: as if nothing was heard
    if (named && !(/^Part \d+$/.test(named) && shifted(i))) {
      // outside the confirmed run a prologue or epilogue is what it says; inside it, it may be prose: only a suggestion
      if (i < first || i > last) add(i, named, true, 'heard')
      else add(i, named, false, 'heard-disagrees')
      continue
    }
    // the first chapter is never speech checked: it takes the shifted title when the next start confirms the shift
    if (i === 0 && first === 1 && shifted(0)) {
      add(0, shifted(0), true, 'renumbered')
      continue
    }
    if (i > first && i < last) {
      // between two starts on the shift: both nearest starts where something was heard have to be on it
      let p = i - 1
      while (p > first && !heardShifts[p].size) p--
      let q = i + 1
      while (q < last && !heardShifts[q].size) q++
      if (agree[p] && agree[q] && shifted(i)) add(i, shifted(i), true, 'renumbered')
      else add(i, shifted(i), false, 'renumbered-edge')
      continue
    }
    // front or back matter titles moved in by the shift ("Dedication", "Acknowledgments") are often not read out: at
    // the edges they are taken as they are, when the section is short
    const quietMatter = shifted(i) && !chapterbotSpeech.isHeadingExpected(shifted(i)) && endOf(i) - startOf(c) <= FRONT_MATTER_MAX_SEC
    if (i < first) {
      const front = s && FRONT_MATTER.find((f) => f.re.test(leadWords(s.after, FRONT_MATTER_LEAD_WORDS)))
      if (front) add(i, front.title, true, 'front-matter')
      else if (quietMatter) add(i, shifted(i), true, 'front-matter')
      // right after a named heading heard before the run ("Prologue") with nothing heard up to the first start on the
      // shift: the numbering between them has no gap, so the shifted title is the one ("Chapter 1" after "Prologue")
      else if (shifted(i) && namedAnchorBefore(i)) add(i, shifted(i), true, 'renumbered')
      else if (shifted(i)) add(i, shifted(i), false, 'renumbered-edge')
      else if (endOf(i) - startOf(c) > FRONT_MATTER_MAX_SEC) add(i, 'Prologue', false, 'front-matter-long')
      else add(i, i === 0 && startOf(c) < 1 ? 'Opening Credits' : 'Front Matter', true, 'front-matter')
      continue
    }
    // after the last confirmed start
    const own = String(c.speech?.after || '')
    const tail = String(chapters[i + 1]?.speech?.before || '')
    const back = BACK_MATTER.find((b) => b.re.test(leadWords(own, BACK_MATTER_LEAD_WORDS)))
    if (quietMatter) add(i, shifted(i), true, 'back-matter')
    else if (back) add(i, back.title, true, 'back-matter')
    else if (CREDITS_RE.test(own) || CREDITS_RE.test(tail)) add(i, 'End Credits', true, 'back-matter')
    else if (shifted(i)) add(i, shifted(i), false, 'renumbered-edge')
    // no title left to shift in (the list's last titles moved off its end): the title stays, but is not confirmed
    else rows.push({ index: c.index ?? i, from: titles[i], to: titles[i], confident: false, why: 'renumbered-edge' })
  }
  return { offset: k, rows }
}

/** Heard chapter numbers that follow a file label's counter: at least this many, and this share on one offset */
const LABEL_OFFSET_MIN = 3
const LABEL_OFFSET_SHARE = 0.75

/**
 * File labels whose counter the narrator's chapter numbers follow at one offset ("The Housemaid - 04" is "Chapter 2",
 * "The Housemaid - 05" is "Chapter 3"): a label start where another number is heard breaks that run, which is the sign
 * of a wrong start a numbered title would give (another chapter's heading heard there). The chapter indexes of those
 * starts; none when the heard numbers follow no single offset (a book with interludes between the numbered chapters).
 *
 * @param {{index: number, title: string, speech?: Object, retitle?: Object}[]} chapters
 * @returns {Set<number>}
 */
function labelNumberOutliers(chapters) {
  const rows = []
  for (const c of chapters || []) {
    const s = c.speech
    if (!s?.label || !s.heading || s.late || s.early) continue
    const heard = /^Chapter (\d+)$/.exec(s.heard || '')
    const counter = /\d+/.exec(String(c.retitle?.from ?? c.title ?? ''))
    if (heard && counter) rows.push({ index: c.index, d: Number(heard[1]) - Number(counter[0]) })
  }
  const out = new Set()
  if (rows.length < LABEL_OFFSET_MIN) return out
  const counts = new Map()
  for (const r of rows) counts.set(r.d, (counts.get(r.d) || 0) + 1)
  const [d, n] = [...counts.entries()].sort((a, b) => b[1] - a[1])[0]
  if (n < LABEL_OFFSET_SHARE * rows.length) return out
  for (const r of rows) if (r.d !== d) out.add(r.index)
  return out
}

/** "Part 1. Three months earlier. Chapter 1." : the part heading and the first heading read after it */
const PART_LEAD_RE = /^[^A-Za-z0-9]*part[^A-Za-z0-9]+(?:[a-z]+ty[\s-]+)?[A-Za-z0-9]+[^A-Za-z0-9]*/i

/**
 * The title for a file label from the heading heard at its start: the heading, and after a part heading the chapter
 * heading read right after it ("Part 1: Chapter 1", "Part 1: Prologue"), as the part's first chapter starts there too.
 *
 * @param {{heard: string, after?: string}} speech
 * @returns {string}
 */
function labelHeading(speech) {
  const heard = speech.heard
  if (!/^Part \d+$/.test(heard)) return heard
  const next = chapterbotSpeech.heardHeading(String(speech.after || '').replace(PART_LEAD_RE, ''))
  return next && !/^Part /.test(next) ? `${heard}: ${next}` : heard
}

/**
 * Titles for chapters named after their file (pure file labels, chapterbotSpeech.fileLabels: "The Housemaid - 04",
 * "Normal People - 002", "Chapter 005 - 00:32:16"): the label names no heading, so the heading heard right at a start
 * is the chapter's title ("Chapter 2"). Only when at least half the labelled starts heard one, so the list mostly gets
 * the book's headings; the others keep their label. Also (confident):
 * - the first chapter, at 0 s, at most FRONT_MATTER_MAX_SEC long and labelled like the second one: "Opening Credits"
 * - a labelled section after the last heading heard that sounds like the credits (speech.expected false): "End Credits"
 *
 * @param {{index: number, title: string, proposedStart?: number, start?: number, speech?: Object}[]} chapters
 * @param {number} T - book duration in seconds
 * @returns {{offset: 0, kind: 'labels', rows: {index: number, from: string, to: string, confident: boolean, why: string}[]}|null}
 */
function retitleLabels(chapters, T) {
  if (!Array.isArray(chapters) || chapters.length < 3) return null
  const n = chapters.length
  const atStart = (c) => !!c.speech?.label && c.speech.heading === true && !!c.speech.heard && !c.speech.late && !c.speech.early
  const labelled = chapters.filter((c) => c.index > 0 && c.speech?.label)
  const heard = labelled.filter(atStart)
  if (!heard.length || heard.length * 2 < labelled.length) return null
  const startOf = (c) => Number(c.proposedStart ?? c.start)
  const endOf = (i) => (i + 1 < n ? startOf(chapters[i + 1]) : T)
  const template = (t) => String(t ?? '').replace(/\d+/g, '#')
  const off = labelNumberOutliers(chapters)
  const rows = []
  const add = (c, to, why) => {
    if (to && to !== c.title) rows.push({ index: c.index, from: c.title, to, confident: true, why })
  }
  let last = -1
  chapters.forEach((c, i) => atStart(c) && (last = i))
  chapters.forEach((c, i) => {
    if (i === 0) {
      if (chapters[1]?.speech?.label && template(c.title) === template(chapters[1].title) && startOf(c) < 1 && endOf(0) - startOf(c) <= FRONT_MATTER_MAX_SEC) add(c, 'Opening Credits', 'front-matter')
      return
    }
    // a number off the counter's run: a suggestion only (labelNumberOutliers)
    if (atStart(c) && off.has(c.index)) rows.push({ index: c.index, from: c.title, to: c.speech.heard, confident: false, why: 'heard-disagrees' })
    else if (atStart(c)) add(c, labelHeading(c.speech), 'heard')
    else if (i > last && c.speech?.label && c.speech.expected === false) add(c, 'End Credits', 'back-matter')
  })
  return rows.length ? { offset: 0, kind: 'labels', rows } : null
}

/**
 * Back matter at the end of a placeholder list whose titles are not shifted: Audible's "Chapter 1" to "Chapter N" count
 * the closing credits (or an author's note) as the last chapters, so in The Girls in the Cabin "Chapter 65" opens with
 * "We hope you have enjoyed this brilliant audio production". From the end of the list back, each section whose title
 * is a placeholder, with no heading heard at its start, that opens with the closing credits (chapterbotSpeech.
 * creditsAtStart: nothing said before them, none of them at the end of the clip before) is 'End Credits' ('Additional
 * Information' for the publisher's notice on training AI, as Audible names it), one whose first
 * CLOSING_MATTER_LEAD_WORDS words name back matter ("Author's note.", "About the author") takes that name (confident,
 * 'back-matter', as retitleFromSpeech names back matter after a shift). The first section from the end that is neither
 * stops it. Only when retitleFromSpeech finds no shift; the starts are not moved.
 *
 * @param {{index: number, title: string, speech?: Object}[]} chapters - snap chapters with speech verdicts, in order
 * @returns {{offset: 0, rows: {index: number, from: string, to: string, confident: boolean, why: string}[]}|null}
 */
function closingMatterFromSpeech(chapters) {
  if (!Array.isArray(chapters) || !hasPlaceholderTitles(chapters)) return null
  const rows = []
  for (let i = chapters.length - 1; i > 0; i--) {
    const c = chapters[i]
    const s = c.speech
    if (!s || s.late || s.early || s.heard || s.heading === true) break
    // the name has to open the section here: the section is a chapter of the list, not one moved in by a shift
    const back = BACK_MATTER.find((b) => b.re.test(leadWords(s.after, CLOSING_MATTER_LEAD_WORDS)))
    // the publisher's notice on training AI is what Audible lists as "Additional Information"
    const closing = chapterbotSpeech.creditsAtStart(s.before, s.after) ? chapterbotSpeech.closingWordsAtStart(s.after) : null
    const to = closing === 'notice' ? 'Additional Information' : closing ? 'End Credits' : back ? back.title : null
    if (!to) break
    rows.unshift({ index: c.index ?? i, from: String(c.title ?? ''), to, confident: true, why: 'back-matter' })
  }
  return rows.length ? { offset: 0, rows } : null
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
 * Titles from the speech: retitleFromSpeech when the whole list is shifted, else the stretches where the list's numbers
 * are off while the heard numbers count up from start to start (headingNumbers.sequenceRetitle; offset null), except
 * for placeholder titles, whose disagreement with the speech is the policy's 'titles-differ'.
 *
 * @param {Object[]} chapters - snap chapters with speech verdicts, in order
 * @param {number} T
 * @returns {{offset: number|null, rows: Object[]}|null}
 */
function titlesFromSpeech(chapters, T) {
  const shifted = retitleFromSpeech(chapters, T)
  if (shifted) return shifted
  // placeholder titles ("Chapter 1".."Chapter N") the speech disagrees with are evaluatePolicy's 'titles-differ'
  if (Array.isArray(chapters) && hasPlaceholderTitles(chapters)) return null
  const rows = headingNumbers.sequenceRetitle(chapters)
  return rows.length ? { offset: null, rows } : null
}

/**
 * Apply titlesFromSpeech (retitleFromSpeech, or the stretches headingNumbers.sequenceRetitle finds) to a merged snap response (a copy): confident titles replace the chapter and proposed
 * titles, the others stay as they are and are marked as suggestions. Each changed chapter gets `retitle`.
 *
 * @param {Object} snap - merged snap response (chapters with speech, proposedChapters)
 * @param {number} T
 * @returns {{snap: Object, retitle: {offset: number, rows: Object[]}|null, suggested: {title: string, start: number, end: number}[]|null}}
 *   suggested: the proposed chapters with the suggestions too, for the review
 */
function applyRetitle(snap, T) {
  const chapters = snap && Array.isArray(snap.chapters) ? snap.chapters : null
  // a list of file labels is named after the headings heard (retitleLabels), never shifted
  const retitle = chapters ? (chapters.some((c) => c.speech?.label) ? retitleLabels(chapters, T) : titlesFromSpeech(chapters, T) || closingMatterFromSpeech(chapters)) : null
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
 * Starts where a part of the book and a chapter share one start, which the speech check cannot confirm on its own
 * (it checks one title against one clip). Each start returned is confirmed, keyed by its index, with why:
 * - 'part-shares-start': a "Part N" title whose part has no audio of its own: the clip opens with the heading of the
 *   next chapter ("Part One: Lady of Shadows" heard "Chapter 1"), the next start is within the clip (AFTER_SEC) and its
 *   speech confirms that heading as its own (its title is it, heard right at its start). A clip with words before the
 *   heading ("was the last. Chapter 1.") is not a part start that shares the chapter's start: the part starts mid-sentence.
 * - 'part-read-as-chapter': the narrator calls the parts chapters: every "Part N" title whose clip opens with a heading
 *   heard "Chapter N" with its own number ("Part Two" / "Chapter 2. 8 August 1944."), at least
 *   PART_AS_CHAPTER_MIN_PARTS of them and no part start heard anything else.
 * - 'part-heading-at-start': a chapter title whose clip opens with a part heading the chapter list has no entry for
 *   ("Part 2. Everything that's worth having is some trouble. L.M. Montgomery." at "Chapter Eleven": the part's epigraph
 *   fills the clip before the chapter heading), the starts before and after it confirm their own headings, and the
 *   parts heard at chapter starts across the book come in increasing order (each part once).
 * Never at a LATE or EARLY start, and only where the start's own heading was not heard.
 *
 * @param {{index: number, title: string, proposedStart?: number, start?: number, speech?: Object}[]} chapters - in order
 * @returns {Map<number, string>} index -> why
 */
function findPartStarts(chapters) {
  const out = new Map()
  if (!Array.isArray(chapters)) return out
  const ok = (c) => !!c?.speech && !c.speech.late && !c.speech.early
  const ownHeading = (c) => c && c.index > 0 && ok(c) && c.speech.heading === true
  const startOf = (c) => Number(c.proposedStart ?? c.start)
  const headings = chapters.map((c) => titleHeading(c.title))
  const partNumber = (h) => (h && /^Part \d+$/.test(h) ? Number(h.slice(5)) : null)
  // the heading the clip opens with (its first word)
  const opening = (c) => (ok(c) ? chapterbotSpeech.heardHeading(c.speech.after, { bare: c.speech.expected !== false, lead: 1 }) : null)

  // the parts: titles "Part N" checked by the speech, with the heading their clip opens with
  const parts = []
  chapters.forEach((c, i) => {
    const n = partNumber(headings[i])
    if (n !== null && c.index > 0 && ok(c)) parts.push({ i, n, opens: opening(c) })
  })
  for (const { i, opens } of parts) {
    const c = chapters[i]
    const next = chapters[i + 1]
    if (c.speech.heading === true || !opens || !next || headings[i + 1] !== opens || !ownHeading(next)) continue
    const gap = startOf(next) - startOf(c)
    if (Number.isFinite(gap) && gap >= 0 && gap <= chapterbotSpeech.AFTER_SEC) out.set(c.index, 'part-shares-start')
  }
  const heardAtParts = parts.filter((p) => p.opens && !out.has(chapters[p.i].index))
  // the heading heard is the title of the next start: that start may be the one off, not a part read as a chapter
  const neighbourTitle = (p) => headings[p.i + 1] === p.opens
  if (heardAtParts.length >= PART_AS_CHAPTER_MIN_PARTS && heardAtParts.every((p) => p.opens === `Chapter ${p.n}` && !neighbourTitle(p))) {
    for (const p of heardAtParts) if (chapters[p.i].speech.heading !== true) out.set(chapters[p.i].index, 'part-read-as-chapter')
  }

  // part headings at chapter starts, for parts the list has no entry for (from the clip itself: clients send the
  // speech without `part`)
  const listed = new Set(headings.filter((h) => partNumber(h) !== null))
  const atChapters = []
  chapters.forEach((c, i) => {
    if (!(c.index > 0 && ok(c) && headings[i] && /^Chapter \d+$/.test(headings[i]))) return
    const words = chapterbotSpeech.headingWords(c.speech.after)
    const lead = chapterbotSpeech.leadingPartHeading(words)
    if (!lead || listed.has(lead.part)) return
    // a heading read after the part heading that is not this chapter's ("Part 1. 3. Millie." at "Chapter 1"): another
    // chapter starts here
    const next = chapterbotSpeech.heardHeading(words.slice(lead.end).map((x) => x.raw + x.sep).join(''))
    if (next && next !== headings[i]) return
    atChapters.push({ i, n: partNumber(lead.part) })
  })
  const increasing = atChapters.every((p, k) => k === 0 || p.n > atChapters[k - 1].n)
  if (increasing) {
    for (const { i } of atChapters) {
      const c = chapters[i]
      if (c.speech.heading === true) continue
      if (ownHeading(chapters[i - 1]) && ownHeading(chapters[i + 1])) out.set(c.index, 'part-heading-at-start')
    }
  }
  return out
}

/** 'part-read-as-chapter' needs at least this many parts heard as "Chapter N" */
const PART_AS_CHAPTER_MIN_PARTS = 3

/**
 * Placeholder titles that differ from the spoken headings while the starts line up: a heading is heard right at most
 * starts, and at most of those it is not the title's own ("Chapter 5" heard at "Chapter 4", with no consistent shift for
 * retitleFromSpeech). Where the narrator reads the titles themselves ("Chapter 12" heard at "Chapter 12", Circe, The
 * Girls in the Cabin) nothing differs: those starts are confirmed by their own headings, and a start that hears another
 * heading there is flagged on its own.
 *
 * @param {{index: number, title: string, speech?: Object}[]} chapters
 * @returns {boolean}
 */
function placeholderTitlesDiffer(chapters) {
  if (!hasPlaceholderTitles(chapters)) return false
  const atStart = chapters.filter((c) => c.index > 0 && !!c.speech?.heard && !c.speech.late && !c.speech.early)
  const other = atStart.filter((c) => c.speech.heading !== true)
  return atStart.length * 2 >= chapters.length - 1 && other.length * 2 > atStart.length
}

/**
 * Strict v1 auto-apply policy over a (complete, speech-checked) snap response.
 *
 * Apply only if the source is aligned Audible chapters or a check of scanner chapters, the snap is complete without
 * not-analysed or failed segments, and every chapter after the first is high confidence with a speech check that is
 * neither LATE nor EARLY and heard its heading (or does not expect one). A spoken heading heard where the title's was
 * not ("Chapter 5" at the start of "Chapter 4") is evidence of a wrong start, except with placeholder titles: when
 * most chapters hear a heading right at their start and most of those headings are not the title's, the starts line
 * up and only the titles differ ('titles-differ', placeholderTitlesDiffer; the review offers the heard ones). Where the
 * headings heard are the titles themselves nothing differs and each start counts on its own. Chapters retitled from
 * the speech first (applyRetitle, or closingMatterFromSpeech for an unshifted placeholder list) count as heard when
 * their new title is what was heard, or front or back matter recognised from the speech; a renumbered chapter with no
 * heading heard, and a suggested title that was not applied ('title-unconfirmed'), still need a look.
 *
 * File labels ("The Housemaid - 04", chapterbotSpeech.fileLabels): the label names no heading, so any heading heard
 * right at the start confirms it (speech.heading of assessLabelSpeech), unless its chapter number breaks the run the
 * other labels' numbers follow ('heard-other-heading', labelNumberOutliers). Their unheard starts are left to the
 * chapter gap (the label family of unspokenHeadings).
 *
 * Headings the narrator does not read: in a title family (or a run of starts with the same opening words) where most
 * starts heard no heading, the unheard starts that consistently sit in the chapter gap count as confirmed by it
 * (unspokenHeadings.findUnspokenHeadings; `headingsUnspoken` says how many). The headings read in their place are
 * returned as `spokenTitles`, to offer, never applied.
 *
 * Front and back matter has no heading to hear. Where its closing credits begin right at the start (speech.credits, see
 * chapterbotSpeech.creditsAtStart), the start is confirmed by them as a chapter start is by its heading, whatever its
 * snap confidence; `creditsConfirmed` (only when there are any) says how many starts below high confidence that confirmed.
 *
 * Numbers heard that differ from the title's where the neighbouring starts show the start is right: a part heading (or
 * one the list has no title for) read before the title's, a title family read with another heading word but its own
 * numbers, one number misheard between two starts that heard their own (headingNumbers.confirmNumbering;
 * `headingsByNumber` says how many, by reason).
 *
 * @param {Object} params
 * @param {string} params.source - 'aligned' | 'near' | 'scanner'
 * @param {Object} params.snap - merged snap response (chapters with confidence, reason, speech)
 * @param {string[]} [params.extra] - more global blockers (e.g. 'user-edited')
 * A part and a chapter that share one start (findPartStarts) count as confirmed too; `partStarts` lists them.
 *
 * @returns {{apply: boolean, blockers: string[], failing: {index: number, why: string[]}[], headingsUnspoken: {confirmed: number, families: Object[]}|null, headingsByNumber: {confirmed: number, why: Object<string, number>}|null, spokenTitles: {index: number, title: string}[], creditsConfirmed?: number, partStarts?: {index: number, why: string}[]}}
 */
function evaluatePolicy({ source, snap, extra = [] }) {
  const blockers = [...extra]
  if (source !== 'aligned' && source !== 'scanner') blockers.push(`source-${source}`)
  if (!snap || !Array.isArray(snap.chapters)) return { apply: false, blockers: [...blockers, 'no-snap'], failing: [], headingsUnspoken: null, headingsByNumber: null, spokenTitles: [] }
  if (!snap.complete) blockers.push('snap-incomplete')
  if ((snap.stats?.failedSegments || 0) > 0) blockers.push('analysis-failed')

  const headingAtStart = (c) => !!c.speech?.heard && !c.speech.late && !c.speech.early
  // titles taken from the speech (applyRetitle): the heading the title now names was heard there, or the section is
  // front or back matter recognised from its place and its speech. A renumbered start heard nothing: still unconfirmed
  const retitled = snap.chapters.some((c) => c.retitle)
  const titleFromSpeech = (c) => !!c.retitle?.confident && c.retitle.why !== 'renumbered'
  const titlesDiffer = !retitled && placeholderTitlesDiffer(snap.chapters)
  if (titlesDiffer) blockers.push('titles-differ')
  // a narrator who does not read the headings (or reads something else in their place): starts in the chapter gap
  // are confirmed by it, see unspokenHeadings.findUnspokenHeadings
  const unspoken = unspokenHeadings.findUnspokenHeadings(snap.chapters, { headingConfirmed: (c) => titleFromSpeech(c) || (titlesDiffer && headingAtStart(c)) })
  const byGap = (c) => unspoken.confirmed.has(c.index)
  // front or back matter whose closing credits begin right at the start (chapterbotSpeech.creditsAtStart: "This has been
  // Heartless Sky, written by...", nothing said between the start and them, none of them before it): the credits are
  // what a heading heard at its start is for a chapter, so the start is confirmed whatever the pause it was placed on
  const byCredits = (c) => c.speech?.credits === true && c.speech.expected === false && !c.speech.late && !c.speech.early
  let creditsConfirmed = 0
  // a part and a chapter that share one start (findPartStarts)
  const partStarts = findPartStarts(snap.chapters)
  const byPart = (c) => partStarts.has(c.index)
  // a chapter heading heard behind a part heading (chapterbotSpeech.assessSpeech) where the list has that part as an
  // entry of its own: the part's start is elsewhere, so this start sits on the part heading and is not confirmed by it
  const listedParts = new Set(snap.chapters.map((c) => titleHeading(c.title)).filter((h) => h && /^Part \d+$/.test(h)))
  const behindListedPart = (c) => {
    const h = titleHeading(c.title)
    if (!listedParts.size || !c.speech?.after || (h && /^Part \d+$/.test(h))) return false
    const lead = chapterbotSpeech.leadingPartHeading(chapterbotSpeech.headingWords(c.speech.after))
    return !!lead && listedParts.has(lead.part)
  }

  // file labels: a heading heard at the start confirms it (chapterbotSpeech.assessLabelSpeech), unless its number breaks
  // the run the other labels' numbers follow
  const labelOff = labelNumberOutliers(snap.chapters)
  // numbers heard that differ from the title's for a reason the neighbouring starts explain (a part heading read first,
  // a family read with another heading word, one number misheard): see headingNumbers.confirmNumbering
  const numbering = headingNumbers.confirmNumbering(snap.chapters, { headingConfirmed: titleFromSpeech })
  const byNumber = (c) => numbering.has(c.index)

  const failing = []
  for (const c of snap.chapters) {
    const why = []
    if (c.reason === 'not-analysed') why.push('not-analysed')
    if (c.reason === 'analysis-failed') why.push('analysis-failed')
    if (c.index > 0) {
      if (c.confidence !== 'high') {
        if (byCredits(c)) creditsConfirmed++
        else why.push(`confidence-${c.confidence || 'none'}`)
      }
      const s = c.speech
      if (!s) why.push('no-speech-check')
      else {
        if (s.late) why.push('late')
        if (s.early) why.push('early')
        if (!((s.heading === true && !behindListedPart(c)) || s.expected === false || (titlesDiffer && headingAtStart(c)) || titleFromSpeech(c) || byGap(c) || byPart(c) || byNumber(c))) why.push('heading-not-heard')
      }
    }
    if (c.speech && c.speech.heard && c.speech.heading === false && !titlesDiffer && !titleFromSpeech(c) && !byGap(c) && !byPart(c) && !byNumber(c)) why.push('heard-other-heading')
    else if (labelOff.has(c.index)) why.push('heard-other-heading')
    if (c.retitle && !c.retitle.confident) why.push('title-unconfirmed')
    if (why.length) failing.push({ index: c.index, why })
  }
  const headingsUnspoken = unspoken.confirmed.size
    ? { confirmed: unspoken.confirmed.size, families: unspoken.families.filter((f) => f.accepted).map((f) => ({ key: f.key, kind: f.kind, members: f.members, confirmed: f.confirmed })) }
    : null
  const headingsByNumber = numbering.size ? { confirmed: numbering.size, why: [...numbering.values()].reduce((o, w) => ({ ...o, [w]: (o[w] || 0) + 1 }), {}) } : null
  return {
    apply: !blockers.length && !failing.length,
    blockers,
    failing,
    headingsUnspoken,
    headingsByNumber,
    spokenTitles: unspoken.spokenTitles,
    ...(creditsConfirmed ? { creditsConfirmed } : {}),
    ...(partStarts.size ? { partStarts: [...partStarts].map(([index, why]) => ({ index, why })) } : {})
  }
}

/**
 * A proposal that waits only for the owner's spot check: the Audible list is 'near' (its runtime NEAR_SEC or less off
 * the audio, not aligned), which is never applied on its own however well it checks out, and every chapter passed the
 * whole check (no failing chapter, no other blocker). It goes to review as "spot check", not as a problem: the review
 * is the owner's decision to take a looser source, not a flaw found in the chapters.
 *
 * @param {{kind?: string, diffSec?: number|null, variant?: string|null}|null} source - the chapters step's source
 * @param {{apply: boolean, blockers: string[], failing: Object[]}|null} evaluation - evaluatePolicy result
 * @returns {{why: 'source-near', diffSec: number|null, variant: string|null}|null}
 */
function spotCheck(source, evaluation) {
  if (!evaluation || evaluation.apply || source?.kind !== 'near') return null
  if ((evaluation.failing || []).length) return null
  const blockers = evaluation.blockers || []
  if (blockers.length !== 1 || blockers[0] !== 'source-near') return null
  return { why: 'source-near', diffSec: typeof source.diffSec === 'number' ? source.diffSec : null, variant: source.variant || null }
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
  GROUP_GAP_SEC,
  COARSE_FACTOR,
  chapterGroups,
  coarserThanEdition,
  ownChapters,
  noChapterSource,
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
  titleHeading,
  retitleFromSpeech,
  labelNumberOutliers,
  retitleLabels,
  titlesFromSpeech,
  closingMatterFromSpeech,
  placeholderTitlesDiffer,
  applyRetitle,
  RECHECK_CLIP_SEC,
  recheckTargets,
  acceptRecheck,
  findPartStarts,
  evaluatePolicy,
  spotCheck,
  summarizeFailing
}
