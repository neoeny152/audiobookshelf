/**
 * Books whose narrator does not read the chapter headings (pure, no I/O).
 *
 * The speech check confirms a start by hearing its heading ("Chapter 12") right after it. Many productions never read
 * the headings, or read something else in their place: Open Throat and I'm Thinking of Ending Things start every
 * chapter straight with the prose, Ripe reads a dictionary entry ("Exocarp. Noun. 1. The outermost layer..."), Listen
 * for the Lie opens every podcast episode with the same jingle ("Listen for the Lie podcast with Ben Owens. Episode
 * 1."), We'll Prescribe You a Cat has music after each "Part N: Name" start. Their starts are aligned and sit inside the
 * long silence the producer puts between chapters, but no heading can ever be heard, so every chapter was flagged.
 *
 * Book-level rule. Chapters are grouped into families: numbered titles with the same words ("Chapter #", "Part #",
 * "Episode # pt #", "Interlude #"), a title without a number that comes back (A Magic Deep and Drowning's eight
 * "Interstitial" sections between the chapters), and starts whose speech opens with the same words (a jingle). A family is unspoken
 * when it has at least UNSPOKEN_MIN_MEMBERS starts that expect a heading and fewer than half of them heard it (a start
 * flagged LATE or EARLY counts as heard: the narrator reads headings, the start is off). In an unspoken family a start
 * whose heading was not heard is confirmed by the chapter gap when
 * - its snap confidence is high, it moved at most GAP_MAX_DELTA_SEC, and it is neither LATE nor EARLY. The move is
 *   measured against the source list's own offset when the family's list is off by the same amount at its starts
 *   (familyOffset: All the Light We Cannot See's Audible starts sit 1.9 s into the speech after each chapter gap, so the
 *   snap moves most of them by -2.13 s onto the gap), or against the drift the snap measured there (expectedDelta), as
 *   the snap's own confidence does
 * - it sits in a pause of at least GAP_MIN_SEC and at least GAP_MEDIAN_FRACTION of the family's median start pause
 *   (the first chapter after the opening credits only needs GAP_MIN_SEC: that gap is the credits' own)
 * - no other heading was heard there (unless it is the family's spoken pattern, see spokenPattern), and the title is
 *   not the last thing said before it (then the start is after its own heading; the speech check's heading search moves
 *   such a start to just before it, chapterLocate.headingJustBefore)
 * and at least GAP_MIN_SHARE of the family's unheard starts are confirmed that way. A family where the unheard starts
 * do not consistently sit in the chapter gap confirms none of them: those are the books whose list is off.
 *
 * Chapters named after their file (chapterbotSpeech.fileLabels: "Normal People - 002", "Chapter 005 - 00:32:16") are
 * one family, kind 'label'. A label names no heading, so a start where none is heard is not a sign of a wrong start
 * even when most labelled starts heard one (We Love You, Bunny reads "Chapter 4" at the chapters and only a name or
 * nothing at the interludes between them): the label family's unheard starts are checked against the chapter gap
 * whatever share of the family heard a heading, with the same rules and thresholds.
 *
 * Spoken titles: when an unspoken family's starts consistently open with a short heading of their own (the word before
 * a marker that repeats, "Exocarp. Noun."; or a short lead that repeats, the POV name "Rowan." / "Fen."), those words
 * are offered as titles. They are never applied without a person choosing them.
 */

const chapterbotSpeech = require('../chapterbotSpeech')

const UNSPOKEN_MIN_MEMBERS = 3
const GAP_MIN_SEC = 1.5
const GAP_MEDIAN_FRACTION = 0.5
const GAP_MAX_DELTA_SEC = 2
const GAP_MIN_SHARE = 0.8
/** A recurring opening: the same first words at this many starts at least */
const OPENING_WORDS = 3
/** Spoken pattern: share of a family's starts that have to follow it */
const PATTERN_MIN_SHARE = 0.6
/** ...a lead of at most this many words */
const PATTERN_MAX_LEAD = 3
/** familyOffset: at least this many moved starts, and GAP_MIN_SHARE of them within OFFSET_TOL_SEC of their median */
const OFFSET_MIN_MOVED = 4
const OFFSET_TOL_SEC = 0.75
/** Starts of an unspoken family that heard a number read alone (strayNumber): at most this share of its unheard ones */
const STRAY_MAX_SHARE = 0.1
const PATTERN_STOP = new Set(['the', 'a', 'an', 'of', 'and', 'i', 'to', 'in', 'it', 'is', 'was', 'he', 'she', 'we', 'you', 'they', 'my', 'his', 'her'])

/**
 * The family of a numbered title: its words with every number as '#', the subtitle after ':' or ' - ' dropped
 * ("Episode 1 pt 2 - The Sweetest Girl" -> "episode # pt #", "Part 3: Koyuki" -> "part #", "Chapter Twelve" ->
 * "chapter #", "One" -> "#"); null for a title without a number.
 *
 * @param {string} title
 * @returns {string|null}
 */
function titleFamily(title) {
  const t = String(title || '')
  const cut = t.split(/\s*(?::|\s[-–—]\s)\s*/)[0] || t
  const out = []
  for (const w of chapterbotSpeech.tokens(cut)) {
    const v = /^\d+$/.test(w) ? '#' : w
    if (v === '#' && out[out.length - 1] === '#') continue
    out.push(v)
  }
  return out.includes('#') ? out.join(' ') : null
}

/**
 * The family of a title without a number that comes back: its words ("Interstitial" -> "interstitial"); null for a
 * title with a number (titleFamily) or without words. Only used for titles at least UNSPOKEN_MIN_MEMBERS starts share.
 *
 * @param {string} title
 * @returns {string|null}
 */
function sameTitleKey(title) {
  const t = chapterbotSpeech.tokens(String(title || ''))
  return t.length && !t.some((w) => /^\d+$/.test(w)) ? t.join(' ') : null
}

/**
 * The offset of a source list that is off by the same amount at every start: the median move of the starts the snap
 * moved, when there are at least OFFSET_MIN_MOVED of them and GAP_MIN_SHARE of them lie within OFFSET_TOL_SEC of it;
 * null otherwise (moves here and there are the list's errors at those starts, not an offset).
 *
 * @param {{delta?: number}[]} chapters
 * @returns {number|null}
 */
function familyOffset(chapters) {
  const moved = chapters.map((c) => Number(c.delta)).filter((d) => Number.isFinite(d) && Math.abs(d) > 0.05)
  if (moved.length < OFFSET_MIN_MOVED) return null
  const m = median(moved)
  const close = moved.filter((d) => Math.abs(d - m) <= OFFSET_TOL_SEC).length
  return close >= GAP_MIN_SHARE * moved.length ? m : null
}

/** A source start this close to the pause the snap put it in is in that same silence */
const SAME_PAUSE_SLACK_SEC = 0.3

/**
 * How far the snap moved a start: nothing when the source start already lay in the pause the start was put in (the
 * same silence, so it plays the same: I Who Have Never Known Men's Part 3, 2.46 s further into a 5 s gap), else
 * against the list's offset or the measured drift when either explains the move
 */
function moveOff(c, offset) {
  const d = Number(c.delta) || 0
  const o = Number(c.originalStart)
  const p = c.pause
  if (p && Number.isFinite(o) && Number.isFinite(p.start) && Number.isFinite(p.end) && p.start - SAME_PAUSE_SLACK_SEC <= o && o <= p.end + SAME_PAUSE_SLACK_SEC) return 0
  let off = Math.abs(d)
  if (offset != null) off = Math.min(off, Math.abs(d - offset))
  if (Number.isFinite(c.expectedDelta)) off = Math.min(off, Math.abs(d - c.expectedDelta))
  return off
}

function plainWords(text) {
  return String(text || '')
    .toLowerCase()
    .replace(/[’']/g, '')
    .split(/[^a-z0-9]+/)
    .filter(Boolean)
}

/** The first OPENING_WORDS words of the speech after a start, when one of them is a real word; null otherwise */
function openingKey(after) {
  const w = plainWords(after).slice(0, OPENING_WORDS)
  if (w.length < OPENING_WORDS || !w.some((x) => x.length >= 4 && !/^\d+$/.test(x))) return null
  return w.join(' ')
}

/** The title is the last thing said before the start ("...my only witness. Thursday."): the start follows its heading */
function titleEndsBefore(title, before) {
  const tt = chapterbotSpeech.tokens(title).filter((t) => t !== 'the' && t !== 'a' && t !== 'of')
  if (!tt.length) return false
  const tail = chapterbotSpeech.tokens(before).slice(-tt.length)
  return tail.length === tt.length && tt.every((t, k) => tail[k] === t)
}

/**
 * The heading heard at a start is only a number read alone ("4. Rue Vauborel" -> "Chapter 4"), not with a heading word,
 * and not the title's own number.
 */
function strayNumber(c) {
  const s = c.speech
  if (!s || !s.heard || !/^Chapter \d+$/.test(s.heard)) return false
  if (chapterbotSpeech.heardHeading(s.after) !== s.heard || chapterbotSpeech.heardHeading(s.after, { bare: false })) return false
  const own = chapterbotSpeech.heardHeading(String(c.title || ''))
  return own !== s.heard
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

/**
 * Words of the speech after a start, with their original spelling (punctuation dropped) and whether punctuation follows.
 */
function leadWords(after, n) {
  const s = String(after || '')
  const re = /[A-Za-z0-9’']+/g
  const out = []
  let m
  while ((m = re.exec(s)) && out.length < n) {
    const next = s.slice(m.index + m[0].length, m.index + m[0].length + 1)
    out.push({ raw: m[0].replace(/[’']$/, ''), w: m[0].toLowerCase().replace(/[’']/g, ''), stop: /[.,;:!?]/.test(next) })
  }
  return out
}

/**
 * The heading the narrator reads at the starts of a family in place of the title, if one is read consistently:
 * - marker: a word that follows a 1..PATTERN_MAX_LEAD word lead at PATTERN_MIN_SHARE of the starts ("Exocarp. Noun.",
 *   "Black hole. Noun.", "Mother, noun"); the lead is the heading
 * - repeated lead: a 1..2 word lead closed by punctuation at PATTERN_MIN_SHARE of the starts, with the same leads
 *   coming back (at most half as many different ones as starts: POV names "Rowan." "Fen." "Dominic,")
 *
 * @param {{index: number, after: string}[]} starts
 * @returns {{kind: 'marker'|'repeated-lead', marker?: string, leads: Map<number, string>}|null} leads by chapter index
 */
function spokenPattern(starts) {
  if (starts.length < UNSPOKEN_MIN_MEMBERS) return null
  const words = starts.map((s) => ({ index: s.index, w: leadWords(s.after, PATTERN_MAX_LEAD + 1) }))
  const need = Math.ceil(PATTERN_MIN_SHARE * starts.length)
  // marker word
  const markerCount = new Map()
  for (const { w } of words) {
    const seen = new Set()
    for (let k = 1; k <= PATTERN_MAX_LEAD && k < w.length; k++) {
      const m = w[k].w
      if (m.length < 3 || /^\d+$/.test(m) || PATTERN_STOP.has(m) || seen.has(m)) continue
      seen.add(m)
      markerCount.set(m, (markerCount.get(m) || 0) + 1)
    }
  }
  let marker = null
  for (const [m, n] of markerCount) if (n >= need && (!marker || n > markerCount.get(marker))) marker = m
  if (marker) {
    const leads = new Map()
    for (const { index, w } of words) {
      const k = w.findIndex((x, j) => j >= 1 && j <= PATTERN_MAX_LEAD && x.w === marker)
      if (k >= 1) leads.set(index, w.slice(0, k).map((x) => x.raw).join(' '))
    }
    // a heading differs from start to start; the same lead everywhere is a jingle ("Listen for the Lie podcast")
    const distinct = new Set([...leads.values()].map((v) => v.toLowerCase()))
    return distinct.size * 2 > leads.size ? { kind: 'marker', marker, leads } : null
  }
  // repeated short lead
  const leads = new Map()
  for (const { index, w } of words) {
    const k = w.findIndex((x) => x.stop)
    if (k >= 0 && k < 2 && !w.slice(0, k + 1).some((x) => /^\d+$/.test(x.w) || PATTERN_STOP.has(x.w))) leads.set(index, w.slice(0, k + 1).map((x) => x.raw).join(' '))
  }
  const distinct = new Set([...leads.values()].map((v) => v.toLowerCase()))
  if (leads.size >= need && distinct.size * 2 <= leads.size) return { kind: 'repeated-lead', leads }
  return null
}

function asTitle(lead) {
  const s = String(lead || '').trim()
  if (!s || /^\d+$/.test(s)) return null
  return s.charAt(0).toUpperCase() + s.slice(1)
}

/**
 * Starts confirmed by the chapter gap in books (or title families) whose headings are not read, and the headings the
 * narrator reads in their place.
 *
 * @param {{index: number, title: string, confidence?: string, delta?: number, expectedDelta?: number, pause?: {duration?: number, start?: number, end?: number}|null, speech?: Object|null}[]} chapters
 *   snap chapters with speech verdicts, in order
 * @param {{headingConfirmed?: (c: Object) => boolean}} [opts] - whether a chapter counts as heard besides
 *   speech.heading (titles taken from the speech)
 * @returns {{confirmed: Set<number>, families: {key: string, kind: string, members: number, unheard: number, confirmed: number, accepted: boolean}[], spokenTitles: {index: number, title: string}[]}}
 */
function findUnspokenHeadings(chapters, { headingConfirmed = () => false } = {}) {
  const confirmed = new Set()
  const families = []
  const spokenTitles = new Map()
  if (!Array.isArray(chapters)) return { confirmed, families, spokenTitles: [] }
  const members = chapters.filter((c) => c.index > 0 && c.speech && c.speech.expected !== false)
  // the first chapter of the book after opening credits or other front matter that is not read out as a heading
  const pos = new Map(chapters.map((c, i) => [c.index, i]))
  const afterFrontMatter = (c) => {
    const i = pos.get(c.index)
    if (!(i > 0)) return false
    for (let k = 0; k < i; k++) if (chapterbotSpeech.isHeadingExpected(chapters[k].title)) return false
    return true
  }
  const heardOk = (c) => c.speech.heading === true || headingConfirmed(c)
  const groups = new Map()
  const add = (key, c) => {
    if (!groups.has(key)) groups.set(key, [])
    groups.get(key).push(c)
  }
  const sameCount = new Map()
  for (const c of members) {
    if (c.speech.label) continue
    const k = titleFamily(c.title) ? null : sameTitleKey(c.title)
    if (k) sameCount.set(k, (sameCount.get(k) || 0) + 1)
  }
  for (const c of members) {
    // chapters named after their file ("Normal People - 002", chapterbotSpeech.fileLabels) are one family: the label
    // names no heading, and a narrator who reads none at all leaves every start to the chapter gap
    if (c.speech.label) {
      add('label:file label', c)
      continue
    }
    const fam = titleFamily(c.title)
    if (fam) add(`title:${fam}`, c)
    else {
      const k = sameTitleKey(c.title)
      if (k && sameCount.get(k) >= UNSPOKEN_MIN_MEMBERS) add(`same:${k}`, c)
    }
  }
  // recurring openings among the starts that heard nothing
  const openings = new Map()
  for (const c of members) {
    if (heardOk(c) || c.speech.late || c.speech.early) continue
    const k = openingKey(c.speech.after)
    if (k) openings.set(k, (openings.get(k) || 0) + 1)
  }
  for (const c of members) {
    const k = openingKey(c.speech.after)
    if (k && (openings.get(k) || 0) >= UNSPOKEN_MIN_MEMBERS) add(`opening:${k}`, c)
  }

  for (const [key, group] of groups) {
    if (group.length < UNSPOKEN_MIN_MEMBERS) continue
    const heardish = group.filter((c) => heardOk(c) || c.speech.late || c.speech.early).length
    // a file label promises no heading: its unheard starts are left to the chapter gap even where most starts heard
    // one (the narrator reads the chapters' headings, the interludes between them have none)
    if (heardish * 2 >= group.length && !key.startsWith('label:')) continue
    const unheard = group.filter((c) => !heardOk(c))
    const pattern = spokenPattern(unheard.map((c) => ({ index: c.index, after: c.speech.after })))
    const gapMedian = median(group.filter((c) => !afterFrontMatter(c)).map(pauseOf))
    const minGap = Math.max(GAP_MIN_SEC, GAP_MEDIAN_FRACTION * (gapMedian ?? 0))
    const offset = familyOffset(group)
    // a number read alone at a start of a family whose narrator reads no numbers is a word of the chapter's name or of
    // its prose ("Number 4, Rue Vauborel" heard "4. Rue Vauborel" at All the Light We Cannot See's "Chapter 33"), not
    // a heading: it does not count as another heading heard, when such starts stay rare in the family
    const strays = new Set(unheard.filter((c) => strayNumber(c)).map((c) => c.index))
    const strayOk = strays.size <= Math.max(1, Math.floor(STRAY_MAX_SHARE * unheard.length))
    const gapOk = (c) => {
      const s = c.speech
      if (s.late || s.early || c.confidence !== 'high') return false
      if (moveOff(c, offset) > GAP_MAX_DELTA_SEC) return false
      const d = pauseOf(c)
      // the gap after the opening credits is the credits' own, not the chapter gap: only the floor applies there
      if (!Number.isFinite(d) || d < (afterFrontMatter(c) ? GAP_MIN_SEC : minGap)) return false
      // another heading heard there means a wrong start, unless it is the family's own spoken heading ("6. Noun.")
      if (s.heard && !(pattern?.kind === 'marker' && pattern.leads.has(c.index)) && !(strayOk && strays.has(c.index))) return false
      return !titleEndsBefore(c.title, s.before)
    }
    const ok = unheard.filter(gapOk)
    const accepted = ok.length > 0 && ok.length >= GAP_MIN_SHARE * unheard.length
    if (accepted) for (const c of ok) confirmed.add(c.index)
    const kind = key.slice(0, key.indexOf(':'))
    families.push({ key: key.slice(key.indexOf(':') + 1), kind, members: group.length, unheard: unheard.length, confirmed: accepted ? ok.length : 0, accepted, ...(offset != null ? { offset: Math.round(offset * 1000) / 1000 } : {}) })
    // a title that comes back is its own heading: what is heard in its place is a mishearing of it ("Emmy" for "Emmie")
    if (pattern && kind !== 'same') {
      for (const [index, lead] of pattern.leads) {
        const title = asTitle(lead)
        const c = group.find((x) => x.index === index)
        if (title && c && title.toLowerCase() !== String(c.title).toLowerCase() && !spokenTitles.has(index)) spokenTitles.set(index, title)
      }
    }
  }
  return { confirmed, families, spokenTitles: [...spokenTitles.entries()].sort((a, b) => a[0] - b[0]).map(([index, title]) => ({ index, title })) }
}

module.exports = {
  UNSPOKEN_MIN_MEMBERS,
  GAP_MIN_SEC,
  GAP_MEDIAN_FRACTION,
  GAP_MAX_DELTA_SEC,
  GAP_MIN_SHARE,
  titleFamily,
  sameTitleKey,
  familyOffset,
  openingKey,
  spokenPattern,
  findUnspokenHeadings
}
