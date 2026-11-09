/**
 * Spoken chapter numbers that differ from the chapter list's numbers (pure, no I/O).
 *
 * The speech check confirms a start by hearing its title's heading ("Chapter 15") right after it. A heading with
 * another number ("18." at "Chapter Fifteen") is evidence of a wrong start, and the start waits for review. In a whole
 * library that happens at starts that are right, for a few reasons that the heard numbers of the neighbouring starts
 * tell apart from a wrong start:
 *
 * - the list's titles are off by one for a stretch (The Girls Before: Audible lists "Chapter 7: Above" twice and has
 *   no "Chapter 25", so 18 starts in a row hear the next number: "8. Below" at the second "Chapter 7: Above", "9.
 *   Above" at "Chapter 8: Below"...). The heard numbers count up one by one from start to start, so every start is a
 *   chapter start and only its title is wrong: sequenceRetitle gives the title of the number heard (from the list
 *   when one of the nearby titles has it, else "Chapter <n>"), as a title from the speech
 * - one number misheard or misread between two starts that heard their own (You Did Nothing Wrong: "18." between
 *   "Chapter Fourteen" and "Chapter Sixteen"; The Housemaid Is Watching "Sixty-nine" for 59; The Amalfi Curse "24."
 *   for 34). Starts lie in order, so nothing but this chapter's heading can sit between its two neighbours' headings:
 *   the start is confirmed and keeps its title, when it sits in a pause as long as a chapter gap (half the family's
 *   median start pause) and the two numbers sound alike (the same last number word and the
 *   tens next to each other: "fifty nine" / "sixty nine", "thirty four" / "twenty four"; or both teens: "fifteen" /
 *   "eighteen"), which a number in the prose rarely does
 * - a part heading read before the chapter's own ("Part 1. 1. Millie." at "Chapter 1", "Part 3 60" at "Chapter 60"):
 *   the speech check reports only the first heading. When no title in the list is that heading (the list has no part
 *   titles), the title is looked for in the speech after it
 * - a title family whose headings are read with another heading word but the same number (All the Light We Cannot
 *   See's "Part One" ... "Part Thirteen" are read "Chapter 1" ... "Chapter 13"): every start of the family that heard a
 *   heading heard its own number, at least NUMBERING_MIN_FAMILY of them, and the heading heard is not the title of a
 *   neighbouring start
 *
 * A start flagged LATE or EARLY, one where another number than a heading's opens the speech ("Hell? Chapter 4." is a
 * heading late in the clip), and starts without both neighbours are never confirmed this way.
 */

const chapterbotSpeech = require('../chapterbotSpeech')

/** A family whose headings are read with another heading word: at least this many starts heard it */
const NUMBERING_MIN_FAMILY = 3
/** A misheard number's start sits in a chapter gap: at least this share of the family's median start pause, and GAP_MIN_SEC */
const GAP_MEDIAN_FRACTION = 0.5
const GAP_MIN_SEC = 1.5
/** Titles this many list positions away at most are looked at for the number heard (as retitleFromSpeech) */
const NUMBERING_MAX_SHIFT = 5

const PLACEHOLDER_TITLE_RE = /^\s*(?:chapter\s*)?0*(\d{1,4})\s*$/i
const HEADING_RE = /^(Chapter|Part) (\d+)$/

/**
 * The numbered heading of a title, as the speech check reports headings: "Chapter Fifteen", "15", "Chapter 9: Above"
 * -> {label: 'Chapter', n}; "Part One" -> {label: 'Part', n: 1}; null for a title without one.
 *
 * @param {string} title
 * @returns {{label: string, n: number}|null}
 */
function headingOf(title) {
  const p = typeof title === 'string' ? title.match(PLACEHOLDER_TITLE_RE) : null
  if (p) return { label: 'Chapter', n: Number(p[1]) }
  const h = chapterbotSpeech.heardHeading(String(title || ''))
  const m = h ? h.match(HEADING_RE) : null
  return m ? { label: m[1], n: Number(m[2]) } : null
}

/** "Chapter 12" / "Part 2" as reported by the speech check */
function parseHeard(heard) {
  const m = typeof heard === 'string' ? heard.match(HEADING_RE) : null
  return m ? { label: m[1], n: Number(m[2]) } : null
}

/** The numbered heading heard right at a start (not LATE or EARLY) */
function heardOf(c) {
  const s = c && c.speech
  if (!s || s.late || s.early) return null
  return parseHeard(s.heard)
}

/** The heading word or the number is the first thing said ("18. She reaches", "Chapter 4."), not a word before it */
function headingFirst(c) {
  const first = chapterbotSpeech.tokens(String(c?.speech?.after || ''))[0] || ''
  return first === 'chapter' || first === 'part' || /^\d+$/.test(first)
}

/** The plain speech check heard the title's own heading at the start */
function ownHeard(c) {
  const s = c && c.speech
  return !!s && s.heading === true && !s.late && !s.early
}

function pauseOf(c) {
  return Number(c.pause?.duration ?? (c.pause ? c.pause.end - c.pause.start : NaN))
}

function median(values) {
  const v = values.filter((x) => Number.isFinite(x)).sort((a, b) => a - b)
  if (!v.length) return null
  const m = Math.floor(v.length / 2)
  return v.length % 2 ? v[m] : (v[m - 1] + v[m]) / 2
}

const UNITS = ['', 'one', 'two', 'three', 'four', 'five', 'six', 'seven', 'eight', 'nine']

/**
 * The last word a number is read with: "fifty nine" -> "nine", "fifteen" / "eighteen" -> "teen", "sixty" -> "ty",
 * "one hundred and four" -> "four"; null below 13 (words of their own: "five" / "nine" are not alike).
 */
function lastNumberWord(n) {
  const r = n % 100
  if (r >= 13 && r <= 19) return 'teen'
  if (r >= 20) return r % 10 ? UNITS[r % 10] : 'ty'
  return null
}

/**
 * Two different numbers read alike: the same count of digits and the same last number word, and above the teens tens
 * next to each other ("fifty nine" / "sixty nine", "thirty four" / "twenty four"; not "twenty four" / "eighty four")
 */
function soundAlike(a, b) {
  if (a === b || String(a).length !== String(b).length) return false
  const w = lastNumberWord(a)
  if (w === null || w !== lastNumberWord(b)) return false
  if (w === 'teen') return Math.floor(a / 100) === Math.floor(b / 100)
  return Math.abs(Math.floor(a / 10) - Math.floor(b / 10)) === 1
}

/**
 * The chapters of each numbered title family (the label of the title's heading), in list order, with their numbers.
 *
 * @param {Object[]} chapters
 * @returns {Map<string, {i: number, c: Object, t: number}[]>}
 */
function families(chapters) {
  const out = new Map()
  chapters.forEach((c, i) => {
    const h = headingOf(c.title)
    if (!h) return
    if (!out.has(h.label)) out.set(h.label, [])
    out.get(h.label).push({ i, c, t: h.n })
  })
  return out
}

/** The number heard at a family member: its own when its heading was heard, else the family's heading heard there */
function numberAt(m, label, ownOk) {
  if (!m) return null
  if (ownOk(m.c)) return m.t
  const h = heardOf(m.c)
  return h && h.label === label && headingFirst(m.c) ? h.n : null
}

/** Words of the speech a title's other words are looked for in, after its heading */
const REST_LEAD_WORDS = 8
const REST_STOP = new Set(['the', 'a', 'an', 'of', 'and'])

/**
 * Whether a title's words besides its heading are heard right after it ("Chapter 8: Below" in "8. Below. I heard a
 * voice"); true for a title that is only its heading. A file name's time ("Chapter 002 - 00:00:09") is not heard.
 */
function restHeard(title, after) {
  const tt = chapterbotSpeech.tokens(String(title || ''))
  const num = tt.findIndex((t) => /^\d+$/.test(t))
  const rest = tt.filter((t, k) => k !== num && t !== 'chapter' && t !== 'part' && !REST_STOP.has(t))
  if (!rest.length) return true
  const heard = chapterbotSpeech.tokens(String(after || '')).slice(0, REST_LEAD_WORDS)
  return rest.every((w) => heard.some((h) => chapterbotSpeech.tokenMatch(h, w)))
}

/**
 * Titles from the speech where the list's numbers are off for a stretch of starts while the heard numbers count up
 * one by one from start to start (see the module comment). Rows as chapterPlan.retitleFromSpeech gives them, confident
 * with why 'heard': the start heard number n, the start before it in the family n - 1 and the start after it n + 1
 * (their own heading or the number heard there), and the title's number is not n. The new title is the nearest title
 * (at most NUMBERING_MAX_SHIFT positions away) whose heading is the number heard and whose other words are heard too
 * (restHeard: "Chapter 8: Below" for "8. Below."), else "<Label> <n>".
 *
 * @param {{index: number, title: string, speech?: Object}[]} chapters - snap chapters with speech verdicts, in order
 * @returns {{index: number, from: string, to: string, confident: boolean, why: string}[]}
 */
function sequenceRetitle(chapters) {
  const rows = []
  if (!Array.isArray(chapters) || chapters.length < 3) return rows
  const headings = chapters.map((c) => headingOf(c.title))
  for (const [label, members] of families(chapters)) {
    for (let k = 1; k + 1 < members.length; k++) {
      const m = members[k]
      if (m.i === 0 || ownHeard(m.c) || !headingFirst(m.c)) continue
      const h = heardOf(m.c)
      if (!h || h.label !== label || h.n === m.t) continue
      const before = numberAt(members[k - 1], label, ownHeard)
      const after = numberAt(members[k + 1], label, ownHeard)
      if (before !== h.n - 1 || after !== h.n + 1) continue
      let to = null
      for (let d = 1; d <= NUMBERING_MAX_SHIFT && !to; d++) {
        for (const j of [m.i + d, m.i - d]) {
          if (j >= 0 && j < chapters.length && headings[j] && headings[j].label === label && headings[j].n === h.n && restHeard(chapters[j].title, m.c.speech.after)) {
            to = String(chapters[j].title)
            break
          }
        }
      }
      rows.push({ index: m.c.index ?? m.i, from: String(m.c.title ?? ''), to: to || `${label} ${h.n}`, confident: true, why: 'heard' })
    }
  }
  return rows.sort((a, b) => a.index - b.index)
}

/**
 * The speech after the heading the speech check reported, when that heading opens the speech ("Part 1. 1. Millie." ->
 * "1. Millie."); null when it does not.
 */
function afterHeading(after, heard) {
  const words = String(after || '')
    .trim()
    .split(/\s+/)
  const first = chapterbotSpeech.tokens(words[0] || '')[0] || ''
  if (first !== 'chapter' && first !== 'part' && !/^\d+$/.test(first)) return null
  for (let k = 1; k <= Math.min(words.length - 1, 4); k++) {
    if (chapterbotSpeech.heardHeading(words.slice(0, k).join(' '), { bare: false }) === heard) return words.slice(k).join(' ')
  }
  return null
}

/**
 * Starts confirmed by the numbers heard although their own heading was not (see the module comment): a part or
 * unlisted heading read first ('heard-after-heading'), a family read with another heading word ('heard-as-label'), a
 * number misheard between two neighbours that heard their own ('number-misheard').
 *
 * @param {{index: number, title: string, confidence?: string, speech?: Object}[]} chapters - snap chapters with speech
 *   verdicts, in order (titles as applied: after applyRetitle)
 * @param {{headingConfirmed?: (c: Object) => boolean}} [opts] - whether a chapter counts as heard besides
 *   speech.heading (titles taken from the speech)
 * @returns {Map<number, string>} chapter index -> why
 */
function confirmNumbering(chapters, { headingConfirmed = () => false } = {}) {
  const out = new Map()
  if (!Array.isArray(chapters) || chapters.length < 3) return out
  const headings = chapters.map((c) => headingOf(c.title))
  const listed = new Set(headings.filter(Boolean).map((h) => `${h.label} ${h.n}`))
  const candidate = (c, i) => i > 0 && c.speech && !c.speech.late && !c.speech.early && c.speech.heading !== true && !headingConfirmed(c)

  // a heading the list has no title for, read before the title's own
  chapters.forEach((c, i) => {
    if (!candidate(c, i) || !c.speech.heard || listed.has(c.speech.heard)) return
    const rest = afterHeading(c.speech.after, c.speech.heard)
    if (!rest) return
    const a = chapterbotSpeech.assessSpeech(String(c.title ?? ''), c.speech.before, rest)
    if (a.heading && !a.late && !a.early) out.set(c.index ?? i, 'heard-after-heading')
  })

  const ownOk = (c) => ownHeard(c) || headingConfirmed(c) || out.has(c.index)

  // a family read with another heading word and its own numbers
  for (const [label, members] of families(chapters)) {
    const heard = members.filter((m) => m.i > 0 && heardOf(m.c) && !ownOk(m.c))
    const same = heard.filter((m) => {
      const h = heardOf(m.c)
      if (h.label === label || h.n !== m.t || !headingFirst(m.c)) return false
      const other = `${h.label} ${h.n}`
      return ![m.i - 1, m.i + 1].some((j) => headings[j] && `${headings[j].label} ${headings[j].n}` === other)
    })
    if (same.length >= NUMBERING_MIN_FAMILY && same.length === heard.length) for (const m of same) out.set(m.c.index ?? m.i, 'heard-as-label')
  }

  // a number misheard between two starts that heard their own, consecutive numbers, in a pause as long as a chapter gap
  for (const [label, members] of families(chapters)) {
    const gap = median(members.filter((m) => ownHeard(m.c)).map((m) => pauseOf(m.c)))
    const minGap = Math.max(GAP_MIN_SEC, GAP_MEDIAN_FRACTION * (gap ?? 0))
    for (let k = 1; k + 1 < members.length; k++) {
      const m = members[k]
      if (m.i === 0 || !candidate(m.c, m.i) || out.has(m.c.index ?? m.i) || !headingFirst(m.c)) continue
      const h = heardOf(m.c)
      // a neighbour's number heard here is a second start for that chapter, not a misheard number
      if (!h || h.label !== label || !soundAlike(h.n, m.t) || Math.abs(h.n - m.t) === 1) continue
      if (!(pauseOf(m.c) >= minGap)) continue
      const p = members[k - 1]
      const q = members[k + 1]
      if (p.t === m.t - 1 && q.t === m.t + 1 && ownOk(p.c) && ownOk(q.c)) out.set(m.c.index ?? m.i, 'number-misheard')
    }
  }
  return out
}

module.exports = {
  NUMBERING_MIN_FAMILY,
  NUMBERING_MAX_SHIFT,
  headingOf,
  soundAlike,
  sequenceRetitle,
  afterHeading,
  confirmNumbering
}
