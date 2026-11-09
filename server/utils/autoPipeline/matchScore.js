/**
 * Auto pipeline match confidence (pure, no I/O).
 *
 * Scores Audible search results against a library item so a match is applied automatically only when it is clearly the
 * same book (and the same edition). Stock BookFinder.calculateMatchConfidence leans on duration (0.7) and has no
 * narrator or series; this scorer weighs title, author, duration, narrator and series and caps the result when an
 * important component disagrees, so a high weighted sum cannot hide a wrong title, author, edition or book number
 * (the books of a series often have nearly the same title and length).
 */

const { levenshteinSimilarity } = require('../index')
const { cleanTitleForCompares, cleanAuthorForCompares } = require('../../finders/BookFinder')
const { getTotalDrift } = require('../mp3SeekIndex')
const { getBookDataFromDir } = require('../scandir')
const parseNameString = require('../parsers/parseNameString')

const WEIGHTS = Object.freeze({ title: 0.35, author: 0.25, duration: 0.25, narrator: 0.1, series: 0.05 })
/** Candidates scored per search (the search returns them sorted by duration difference) */
const MAX_CANDIDATES = 5
/** Candidates kept for the review UI */
const KEEP_CANDIDATES = 3
/** A second different ASIN within this many points of the best one makes the match ambiguous */
const AMBIGUOUS_POINTS = 3
const SERIES_NAME_MIN_SIMILARITY = 0.8

const CAPS = Object.freeze({
  TITLE: { below: 0.75, cap: 60, why: 'title' },
  AUTHOR: { below: 0.6, cap: 60, why: 'author' },
  EDITION: { overPct: 15, cap: 70, why: 'duration' },
  EVIDENCE: { cap: 80, why: 'evidence' },
  /** the same series with another book number: another book of the series */
  SERIES: { cap: 60, why: 'series' },
  /** a book number in the item title that the candidate does not have ("Series 02" vs book 1 of the series) */
  NUMBER: { cap: 70, why: 'number' },
  /** a translation: the item's language tag names another language than the candidate's */
  LANGUAGE: { cap: 60, why: 'language' }
})

/**
 * @typedef ScoringItem
 * @property {string} title
 * @property {string} [subtitle]
 * @property {string[]} authors
 * @property {string[]} narrators
 * @property {number|null} durationSec
 * @property {{name: string, sequence: string|null}[]} series
 * @property {string|null} [language] - languageName of the book's language tag
 * @property {string[]} [altTitles] - other local records of the title (folder name, album tag)
 * @property {string[][]} [altAuthors] - other local records of the authors (album artist / artist tags, folders)
 * @property {string|null} [storeLanguage] - the language the library's Audible store sells (REGION_LANGUAGE), set by the
 *   pipeline: the audio's language when the book has no language tag (see isTranslationOf)
 */

const uniqueStrings = (values) => [...new Set(values.filter((v) => typeof v === 'string' && v.trim()).map((v) => v.replace(/\s+/g, ' ').trim()))]
const parseNames = (value) => (typeof value === 'string' && value.trim() ? parseNameString.parse(value)?.names || [] : [])

/**
 * The other places a library item records its title and authors, besides the book metadata the scanner chose: the
 * folder layout as the stock scanner reads it (Author/Series/Title, and the top folder of a deeper layout), the album
 * tag, and the album artist and artist tags of the first audio file. Rips often put the narrator in the artist tag, or
 * the series name or title in the author, while one of these still holds the real one.
 *
 * @param {import('../../models/LibraryItem')} libraryItem - expanded
 * @returns {{altTitles: string[], altAuthors: string[][]}}
 */
function localMetadataSources(libraryItem) {
  const altTitles = []
  const altAuthors = []
  const relPath = typeof libraryItem?.relPath === 'string' ? libraryItem.relPath.replace(/\\/g, '/').replace(/^\/+|\/+$/g, '') : ''
  // a single file in the library folder has no folder of its own; a single folder is the title, not an author
  const parts = libraryItem?.isFile ? [] : relPath.split('/').filter(Boolean)
  if (parts.length) {
    const fromDir = getBookDataFromDir(parts.join('/'))
    if (fromDir.title) altTitles.push(fromDir.title)
    if (parts.length >= 2) {
      if (fromDir.authors?.length) altAuthors.push(fromDir.authors)
      if (parts.length > 3) altAuthors.push(parseNames(parts[0]))
    }
  }
  const tags = (libraryItem?.media?.includedAudioFiles || []).find((af) => af?.metaTags)?.metaTags || {}
  if (typeof tags.tagAlbum === 'string') altTitles.push(tags.tagAlbum)
  for (const tag of [tags.tagAlbumArtist, tags.tagArtist]) altAuthors.push(parseNames(tag))
  const seen = new Set()
  return {
    altTitles: uniqueStrings(altTitles),
    altAuthors: altAuthors
      .map((names) => uniqueStrings(names))
      .filter((names) => {
        const key = names.join('|').toLowerCase()
        if (!names.length || seen.has(key)) return false
        seen.add(key)
        return true
      })
  }
}

/**
 * The fields of a library item the scorer looks at.
 *
 * @param {import('../../models/LibraryItem')} libraryItem - expanded
 * @returns {ScoringItem}
 */
function itemForScoring(libraryItem) {
  const media = libraryItem.media
  return {
    title: media.title || '',
    subtitle: media.subtitle || '',
    authors: (media.authors || []).map((a) => a.name).filter(Boolean),
    narrators: (media.narrators || []).filter(Boolean),
    durationSec: Number.isFinite(media.duration) && media.duration > 0 ? media.duration + getTotalDrift(media.includedAudioFiles).drift : null,
    series: (media.series || []).map((s) => ({ name: s.name, sequence: s.bookSeries?.sequence ?? null })),
    language: languageName(media.language),
    ...localMetadataSources(libraryItem)
  }
}

function splitNames(value) {
  if (Array.isArray(value)) return value.filter((v) => typeof v === 'string' && v.trim()).map((v) => v.trim())
  if (typeof value !== 'string') return []
  return value
    .split(',')
    .map((v) => v.trim())
    .filter(Boolean)
}

function escapeRe(s) {
  return s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')
}

const SEP = String.raw`[\s,.:;_\-–—()\[\]#]*`
const ROMAN = String.raw`(?:x{0,2}(?:ix|iv|v?i{0,3}))`
const NUMBER = String.raw`(?:(?:book|bk|vol|volume|no|number)?\.?\s*#?\s*\d+(?:\.\d+)?|(?:book|bk|vol|volume)?\.?\s*\b${ROMAN}\b)`
/** words a mistyped title repeats ("The The 4 Disciplines of Execution") */
const REPEATED_WORD = /\b(the|a|an|of|and|to|in|on)\s+\1\b/gi

/**
 * The initials of a series name ("Zodiac Academy" -> "za", "Harry Potter (Narrated by Stephen Fry)" -> "hp"), for
 * title prefixes that abbreviate the series ("ZA - Ruthless Fae", "HP07: Harry Potter and ...").
 */
function seriesInitials(name) {
  const words = String(name || '')
    .replace(/\([^)]*\)|\[[^\]]*\]/g, ' ')
    .split(/[\s\-–—:,]+/)
    .filter((w) => /^[a-z]/i.test(w))
  if (words.length > 1 && /^the$/i.test(words[0])) words.shift()
  return words.length >= 2 ? words.map((w) => w[0].toLowerCase()).join('') : null
}

/**
 * Item title variants without series and book number decorations, e.g. "Dungeon Crawler Carl 01 - Carl's Doomsday
 * Scenario" -> "Carl's Doomsday Scenario", "Black Ice (Book 3)" -> "Black Ice", "Golden Son [Red Rising II]" ->
 * "Golden Son", "ZA - Ruthless Fae" -> "Ruthless Fae" (ZA: the initials of the Zodiac Academy series), "14 A Memory of
 * Light" -> "A Memory of Light", "The The 4 Disciplines" -> "The 4 Disciplines". Book numbers are left to
 * numberConflict, which caps a candidate that does not have the number the item title has.
 *
 * @param {string} title
 * @param {string[]} seriesNames - the item's and the candidate's series
 * @returns {string[]} unique non-empty variants, the original first
 */
function titleVariants(title, seriesNames) {
  const variants = [title]
  const add = (v) => {
    const t = v.replace(/\s+/g, ' ').trim()
    if (t && !variants.includes(t)) variants.push(t)
  }
  const initials = new Set(seriesNames.map(seriesInitials).filter(Boolean))
  const stripNumbers = (t) =>
    t
      // "Book 3", "Vol. 2", "#4", "Book Three" stay out of the comparison
      .replace(new RegExp(String.raw`[\s,(\[]*\b(?:book|bk|vol|volume)\b\.?\s*#?\s*\d+(?:\.\d+)?[)\]]?`, 'gi'), ' ')
      .replace(/[\s,(\[]*#\s*\d+(?:\.\d+)?[)\]]?/g, ' ')
      // a leading track or list index: "01 - ", "1. "
      .replace(/^\s*\d+(?:\.\d+)?\s*[-–—.:)]+\s*/, '')
      .replace(/[\s\-–—:,]+$/, '')
  // decorations that are never part of a title, each tried alone and all together
  const tidy = [
    // a bracketed tag: "[Red Rising II]", "[Pen Pals Duet, bk 1]", "[Dramatized Adaptation]"
    (t) => t.replace(/\s*\[[^\]]*\]\s*/g, ' '),
    (t) => t.replace(REPEATED_WORD, '$1'),
    // a leading book number without a separator: "14 A Memory of Light"
    (t) => t.replace(/^\s*\d{1,3}\s+(?=[a-z])/i, ''),
    // a series abbreviation: "ZA - Ruthless Fae", "HP07: Harry Potter and the Deathly Hallows"
    (t) => {
      const m = t.match(/^\s*([A-Z]{2,5})\s*\d{0,3}\s*(?::|\s[-–—])\s*(\S.*)$/)
      return m && initials.has(m[1].toLowerCase()) ? m[2] : t
    }
  ]
  const bases = [title]
  for (const fn of tidy) {
    const alone = fn(title).replace(/\s+/g, ' ').trim()
    if (alone && !bases.includes(alone)) bases.push(alone)
  }
  const all = tidy
    .reduce((t, fn) => fn(t), title)
    .replace(/\s+/g, ' ')
    .trim()
  if (all && !bases.includes(all)) bases.push(all)
  for (const base of bases) {
    add(base)
    add(stripNumbers(base))
  }
  for (const name of seriesNames) {
    if (!name || name.length < 3) continue
    const n = escapeRe(name.trim())
    // series prefix: "Series 01 - Title", "Series, Book 1: Title", "Series #1 - Title"
    const prefix = new RegExp(String.raw`^\s*${n}${SEP}(?:${NUMBER})?${SEP}`, 'i')
    // series suffix: "Title (Series, Book 1)", "Title - Series 1", "Title: Series #1", "Title [Series II]"
    const suffix = new RegExp(String.raw`${SEP}${n}${SEP}(?:${NUMBER})?${SEP}$`, 'i')
    for (const t of bases.flatMap((b) => [b, stripNumbers(b)])) {
      const p = t.replace(prefix, '')
      if (p !== t) add(stripNumbers(p))
      const s = t.replace(suffix, '')
      if (s !== t) add(stripNumbers(s))
    }
  }
  return variants
}

/**
 * A title that only names the series and the book number ("Zodiac Academy 2", "Red Rising, Book 5").
 */
function isSeriesNumberTitle(title, seriesNames) {
  if (!titleNumbers(title).length) return false
  return seriesNames.some((name) => {
    if (!name || name.length < 3) return false
    const re = new RegExp(String.raw`^${SEP}${escapeRe(name.trim())}${SEP}(?:${NUMBER})${SEP}$`, 'i')
    return re.test(String(title))
  })
}

/**
 * Title component: the best of plain clean titles and "title: subtitle" on both sides, over the variants of the
 * item's title and of its other local titles (folder, album tag). A candidate titled with only its series and number
 * ("Zodiac Academy 2", subtitle "Ruthless Fae: An Academy Bully Romance") is compared by its subtitle as well.
 */
function titleScore(item, candidate) {
  if (!item.title || !candidate.title) return null
  const seriesNames = [...item.series.map((s) => s.name), ...(Array.isArray(candidate.series) ? candidate.series.map((s) => s?.series) : [])].filter((s) => typeof s === 'string')
  const candPlains = [cleanTitleForCompares(candidate.title)]
  if (candidate.subtitle && isSeriesNumberTitle(candidate.title, seriesNames)) candPlains.push(cleanTitleForCompares(candidate.subtitle))
  const candFull = cleanTitleForCompares(candidate.subtitle ? `${candidate.title}: ${candidate.subtitle}` : candidate.title, true)
  let best = 0
  for (const [i, source] of [item.title, ...(item.altTitles || [])].entries()) {
    for (const variant of titleVariants(source, seriesNames)) {
      const plain = cleanTitleForCompares(variant)
      // the subtitle belongs to the metadata title only
      const full = cleanTitleForCompares(i === 0 && item.subtitle ? `${variant}: ${item.subtitle}` : variant, true)
      for (const candPlain of candPlains) if (plain && candPlain) best = Math.max(best, levenshteinSimilarity(plain, candPlain))
      if (full && candFull) best = Math.max(best, levenshteinSimilarity(full, candFull))
      if (best === 1) return best
    }
  }
  return best
}

/**
 * For each item name, the best similarity against the candidate names; the mean.
 */
function namesScore(itemNames, candidateValue) {
  const mine = itemNames.map(cleanAuthorForCompares).filter(Boolean)
  const theirs = splitNames(candidateValue).map(cleanAuthorForCompares).filter(Boolean)
  if (!mine.length || !theirs.length) return null
  const scores = mine.map((a) => Math.max(...theirs.map((b) => levenshteinSimilarity(a, b))))
  return scores.reduce((s, v) => s + v, 0) / scores.length
}

/** how close a name must be to a candidate's author or narrator to count as that credit */
const CREDIT_MIN_SIMILARITY = 0.85

/** a role after a name: "E. Madison Shimoda - translator", "Amy Sherman-Palladino - foreword" */
const ROLE_SUFFIX = /\s*(?:[-–—:,]\s*|\s\()(?:foreword|forward|translator|translated by|traducteur|traductrice|editor|edited by|introduction|intro|afterword|contributor|illustrator|adapter|adaptation|preface|epilogue)\b[^,]*?\)?\s*$/i

/** a name without a role suffix, for comparing */
const withoutRole = (name) => String(name).replace(ROLE_SUFFIX, '').trim()

/**
 * Names in one credit field: "Nick Medina/Elva Guerra", "Kate Morton - Claire Foy" are two people.
 */
function splitCredits(names) {
  return names
    .map(withoutRole)
    .flatMap((n) => String(n).split(/\s*[/;&]\s*|\s+[-–—]\s+/))
    .map((n) => n.trim())
    .filter(Boolean)
}

/**
 * Not a person: a stray initial ("C" of a cut-off tag), or the book's own title or series name in an author field
 * ("The Glass Castle" by "The Glass Castle", "A Memory of Light" by "The Wheel of Time").
 */
function isNotAName(name, item) {
  const clean = cleanAuthorForCompares(name)
  if ((clean.match(/\p{L}/gu) || []).length < 2) return true
  const titles = [item.title, ...item.series.map((s) => s.name)].map((t) => cleanTitleForCompares(t)).filter(Boolean)
  const asTitle = cleanTitleForCompares(name)
  return titles.some((t) => levenshteinSimilarity(asTitle, t) >= 0.9)
}

/**
 * Author and narrator components with the credits sorted out against the candidate: a name in the item's author field
 * that is one of the candidate's narrators (and not one of its authors) is a narrator credit, and a name in the item's
 * narrator field that is one of its authors (and not a narrator) is an author credit (fields swapped). When the
 * author field holds no author at all (only narrators, the title or the series), the item's other local author records
 * are compared instead; of the records that name an author, the best one counts.
 *
 * @returns {{author: number|null, narrator: number|null}}
 */
function creditScores(item, candidate) {
  const candAuthorNames = splitNames(candidate.author).map(withoutRole).filter(Boolean)
  const candNarratorNames = splitNames(candidate.narrator).map(withoutRole).filter(Boolean)
  const candAuthors = candAuthorNames.map(cleanAuthorForCompares).filter(Boolean)
  const candNarrators = candNarratorNames.map(cleanAuthorForCompares).filter(Boolean)
  const best = (name, list) => (list.length ? Math.max(...list.map((c) => levenshteinSimilarity(cleanAuthorForCompares(name), c))) : 0)
  const isNarratorCredit = (n) => best(n, candNarrators) >= CREDIT_MIN_SIMILARITY && best(n, candNarrators) > best(n, candAuthors)
  const isAuthorCredit = (n) => best(n, candAuthors) >= CREDIT_MIN_SIMILARITY && best(n, candAuthors) > best(n, candNarrators)
  // a name the candidate has as its author is a name, whatever else the item calls it (a series named after the author)
  const isName = (n) => best(n, candAuthors) >= CREDIT_MIN_SIMILARITY || !isNotAName(n, item)

  let author = null
  let movedToNarrators = []
  for (const [i, source] of [item.authors, ...(item.altAuthors || [])].entries()) {
    const names = splitCredits(source).filter(isName)
    if (i === 0) movedToNarrators = names.filter(isNarratorCredit)
    const authors = names.filter((n) => !isNarratorCredit(n))
    if (!authors.length) continue
    const s = namesScore(authors, candAuthorNames)
    if (s !== null && (author === null || s > author)) author = s
    // the book's own author field decides when it names an author
    if (i === 0 && author !== null) break
  }
  const narrators = [...splitCredits(item.narrators).filter((n) => !isAuthorCredit(n)), ...movedToNarrators]
  return { author, narrator: namesScore(narrators, candNarratorNames) }
}

/**
 * @returns {{score: number|null, diffPct: number|null}}
 */
function durationScore(item, candidate) {
  const candMin = typeof candidate.duration === 'number' && candidate.duration > 0 ? candidate.duration : null
  if (!item.durationSec || !candMin) return { score: null, diffPct: null }
  const itemMin = item.durationSec / 60
  const diff = Math.abs(itemMin - candMin)
  const diffPct = (diff / itemMin) * 100
  const full = Math.max(2, itemMin * 0.01)
  const zero = itemMin * 0.1
  let score
  if (diff <= full) score = 1
  else if (diff >= zero || zero <= full) score = 0
  else score = 1 - (diff - full) / (zero - full)
  return { score, diffPct }
}

function sameSequence(a, b) {
  if (a === null || a === undefined || b === null || b === undefined || a === '' || b === '') return false
  const na = Number(String(a).trim())
  const nb = Number(String(b).trim())
  if (Number.isFinite(na) && Number.isFinite(nb)) return na === nb
  return String(a).trim().toLowerCase() === String(b).trim().toLowerCase()
}

function seriesScore(item, candidate) {
  const mine = item.series.filter((s) => s.name && s.sequence !== null && s.sequence !== undefined && s.sequence !== '')
  const theirs = Array.isArray(candidate.series) ? candidate.series.filter((s) => s && typeof s.series === 'string') : []
  if (!mine.length || !theirs.length) return null
  let known = false
  for (const s of mine) {
    for (const c of theirs) {
      if (levenshteinSimilarity(s.name.toLowerCase().trim(), c.series.toLowerCase().trim()) < SERIES_NAME_MIN_SIMILARITY) continue
      if (sameSequence(s.sequence, c.sequence)) return 1
      known = true
    }
  }
  return known ? 0 : null
}

/**
 * Book numbers in a title: integers of up to 3 digits, leading zeros dropped ("02" -> 2). Longer numbers (years such
 * as 1984) are not book numbers.
 *
 * @param {string} text
 * @returns {number[]}
 */
function titleNumbers(text) {
  return (String(text || '').match(/(?<![\d.])\d{1,3}(?![\d.])/g) || []).map(Number)
}

/**
 * A number in the item title that is neither in the candidate's title or subtitle nor one of its series positions.
 * "Dungeon Crawler Carl 02" against book 1 of the series is another book, however close the titles are.
 */
function numberConflict(item, candidate) {
  const mine = titleNumbers(item.title)
  if (!mine.length) return false
  const theirs = new Set([...titleNumbers(candidate.title), ...titleNumbers(candidate.subtitle)])
  for (const s of Array.isArray(candidate.series) ? candidate.series : []) {
    const n = Number(String(s?.sequence ?? '').trim())
    if (s?.sequence !== null && s?.sequence !== undefined && String(s.sequence).trim() !== '' && Number.isFinite(n)) theirs.add(n)
  }
  return mine.some((n) => !theirs.has(n))
}

const round2 = (v) => (v === null ? null : Math.round(v * 100) / 100)

/**
 * Score one search result against the item.
 *
 * @param {ScoringItem} item
 * @param {Object} candidate - BookFinder/Audible result ({title, subtitle, author, narrator, duration (minutes), series, asin})
 * @returns {{asin: string|null, title: string, author: string|null, narrator: string|null, durationMin: number|null, confidence: number, components: Object, caps: string[], durationDiffPct: number|null}}
 */
function scoreCandidate(item, candidate) {
  const title = titleScore(item, candidate)
  const { author, narrator } = creditScores(item, candidate)
  const { score: duration, diffPct } = durationScore(item, candidate)
  const series = seriesScore(item, candidate)
  const components = { title, author, duration, narrator, series }

  let sum = 0
  let weights = 0
  for (const [key, weight] of Object.entries(WEIGHTS)) {
    if (components[key] === null) continue
    sum += weight * components[key]
    weights += weight
  }
  let confidence = weights ? Math.round((sum / weights) * 100) : 0

  const caps = []
  const cap = (rule) => {
    caps.push(rule.why)
    confidence = Math.min(confidence, rule.cap)
  }
  if (title === null || title < CAPS.TITLE.below) cap(CAPS.TITLE)
  if (item.authors.length && author !== null && author < CAPS.AUTHOR.below) cap(CAPS.AUTHOR)
  if (diffPct !== null && diffPct > CAPS.EDITION.overPct) cap(CAPS.EDITION)
  if ((author !== null) + (duration !== null) < 2) cap(CAPS.EVIDENCE)
  if (series === 0) cap(CAPS.SERIES)
  if (numberConflict(item, candidate)) cap(CAPS.NUMBER)
  const language = languageName(candidate.language)
  if (differentLanguages(item.language, language)) cap(CAPS.LANGUAGE)

  return {
    asin: typeof candidate.asin === 'string' && candidate.asin ? candidate.asin : null,
    title: candidate.title || '',
    author: typeof candidate.author === 'string' ? candidate.author : null,
    narrator: typeof candidate.narrator === 'string' ? candidate.narrator : null,
    durationMin: typeof candidate.duration === 'number' && candidate.duration > 0 ? candidate.duration : null,
    confidence,
    components: Object.fromEntries(Object.entries(components).map(([k, v]) => [k, round2(v)])),
    caps,
    durationDiffPct: diffPct === null ? null : Math.round(diffPct * 10) / 10,
    language,
    // the Audible catalogue runtime, when the edition's measured chapter runtime replaced it (see isSameBookOtherRuntime)
    ...(typeof candidate.catalogDuration === 'number' && candidate.catalogDuration > 0 ? { catalogDurationMin: candidate.catalogDuration } : {})
  }
}

/**
 * A close second candidate that is a translation of the best one, not another edition of the audio: the best one is in
 * the audio's language, the second one in another known language (Audible lists the German and Italian editions of an
 * English book in its US store under the same title and author, with a runtime close to the original's). With a
 * language tag on the item the translation is already capped (CAPS.LANGUAGE); without one the audio's language is the
 * one the library's Audible store sells (ScoringItem.storeLanguage), which is only enough to tell the two apart, never
 * to reject a candidate on its own: a best candidate in another language than the store's still needs review when a
 * candidate in the store's language comes close, and one that is not close is matched as before. A second candidate
 * whose narrator is closer to the item's narrators than the best one's stays a rival (the audio may be that reading).
 * Left open: an untagged translation whose runtime is within 1 % of the original's, without narrators, in a store of
 * another language, takes the store language's edition; the speech check of its Audible chapters is then expected not to
 * hear their headings in the audio, so the chapters wait for review.
 *
 * @param {ReturnType<typeof scoreCandidate>} best
 * @param {ReturnType<typeof scoreCandidate>} other
 * @param {string|null} language - the item's language tag, else its store's language (languageName)
 * @returns {boolean}
 */
function isTranslationOf(best, other, language) {
  if (!isKnownLanguage(language)) return false
  if (best?.language !== language || !differentLanguages(language, other?.language)) return false
  // the item's narrator reads the other one better: that is the audio's edition whatever the store sells
  const mine = best.components?.narrator
  const theirs = other.components?.narrator
  if (typeof theirs === 'number' && theirs > (typeof mine === 'number' ? mine : 0)) return false
  return true
}

/**
 * Decide on a match.
 *
 * @param {ScoringItem} item
 * @param {Object[]} candidates - search results in search order
 * @param {number} minConfidence - integer percent
 * @param {number} [maxCandidates] - candidates scored (a pooled search scores more)
 * @returns {{result: 'matched'|'needs-review', reason: string|null, confidence: number|null, asin: string|null, candidate: Object|null, candidates: Object[]}}
 *   `candidate` is the search result to apply; `candidates` the top scores for the UI
 */
function pickMatch(item, candidates, minConfidence, maxCandidates = MAX_CANDIDATES) {
  const pool = (Array.isArray(candidates) ? candidates : []).filter((c) => c && typeof c === 'object').slice(0, maxCandidates)
  const scored = pool.map((c, i) => ({ score: scoreCandidate(item, c), source: c, order: i })).filter((s) => s.score.asin)
  // best first; ties keep the search order (closest duration)
  scored.sort((a, b) => b.score.confidence - a.score.confidence || a.order - b.order)
  const top = scored.slice(0, KEEP_CANDIDATES).map((s) => s.score)

  if (!scored.length) return { result: 'needs-review', reason: 'no-match', confidence: null, asin: null, candidate: null, candidates: [] }
  const best = scored[0]
  if (best.score.confidence < minConfidence) {
    return { result: 'needs-review', reason: 'low-confidence', confidence: best.score.confidence, asin: best.score.asin, candidate: null, candidates: top }
  }
  const language = isKnownLanguage(item?.language) ? item.language : isKnownLanguage(item?.storeLanguage) ? item.storeLanguage : null
  const rival = scored.find((s) => s.score.asin !== best.score.asin && s.score.confidence >= minConfidence && best.score.confidence - s.score.confidence <= AMBIGUOUS_POINTS && !isTranslationOf(best.score, s.score, language))
  if (rival) {
    return { result: 'needs-review', reason: 'ambiguous', confidence: best.score.confidence, asin: best.score.asin, candidate: null, candidates: top }
  }
  return { result: 'matched', reason: null, confidence: best.score.confidence, asin: best.score.asin, candidate: best.source, candidates: top }
}

//
// Fork: fallbacks when the book's ASIN is not found in the library's Audible region
//

/** Audible regions (audnexus) by the AUDIBLE_LOCALE values rippers write, and locale codes */
const LOCALE_REGIONS = Object.freeze({
  us: 'us',
  usa: 'us',
  'united states': 'us',
  uk: 'uk',
  gb: 'uk',
  'united kingdom': 'uk',
  ca: 'ca',
  canada: 'ca',
  au: 'au',
  australia: 'au',
  in: 'in',
  india: 'in',
  de: 'de',
  germany: 'de',
  deutschland: 'de',
  fr: 'fr',
  france: 'fr',
  it: 'it',
  italy: 'it',
  es: 'es',
  spain: 'es',
  jp: 'jp',
  japan: 'jp'
})

/**
 * @param {string|null} locale - AUDIBLE_LOCALE tag ("india", "uk", "en_IN", "en-GB")
 * @returns {string|null} audnexus region
 */
function regionForLocale(locale) {
  if (typeof locale !== 'string' || !locale.trim()) return null
  const v = locale.trim().toLowerCase()
  if (LOCALE_REGIONS[v]) return LOCALE_REGIONS[v]
  // en_IN, en-GB, fr_CA
  const country = v.split(/[_-]/).pop()
  return LOCALE_REGIONS[country] || null
}

/**
 * The Audible locale named in the item's audio file tags, first file that has one.
 *
 * @param {import('../../models/LibraryItem')} libraryItem - expanded
 * @returns {string|null} audnexus region
 */
function fileRegionOf(libraryItem) {
  for (const af of libraryItem?.media?.includedAudioFiles || []) {
    const region = regionForLocale(af?.metaTags?.tagAudibleLocale)
    if (region) return region
  }
  return null
}

/**
 * A subtitle that is a marketing line, not a subtitle ("The spellbinding sequel to The Knight and the Moth from
 * multi-million-copy bestseller ..."). Some Audible stores and rips put the blurb there.
 *
 * @param {string|null} subtitle
 * @returns {boolean}
 */
function isBlurbSubtitle(subtitle) {
  if (typeof subtitle !== 'string' || !subtitle.trim()) return false
  const s = subtitle.trim()
  if (/\b(best-?sell(ing|er)s?|sequel to|million[- ]copy|copies sold|author of|from the (author|creator)|award[- ]winning|instant (no\.? ?1|#1|number one)|sunday times|new york times|must-read|spellbinding|unmissable|gripping|page-turner)\b/i.test(s)) return true
  return s.split(/\s+/).length > 12
}

/**
 * The title to search Audible with: without "(Unabridged)", file types, series and book number decorations.
 *
 * @param {ScoringItem} item
 * @returns {string}
 */
function searchTitleFor(item) {
  const original = String(item.title || '').trim()
  let t = original
    .replace(/[([{]\s*(un)?abridged\s*[)\]}]/gi, ' ')
    .replace(/[\s,:-]+(un)?abridged\s*$/i, ' ')
    // a bracketed tail with a book number or series: "Black Ice (Book 3)", "Title [Series #2]"
    .replace(/\s*[([{][^)\]}]*(\bbook\b|\bbk\b|\bvol\b|\bvolume\b|\bseries\b|#\s*\d|\b\d{1,3}\b)[^)\]}]*[)\]}]\s*$/i, ' ')
    .replace(/\s+/g, ' ')
    .trim()
  // a series prefix with a book number: "Dungeon Crawler Carl 01 - Carl's Doomsday Scenario", "Series, Book 2 - Title"
  const dash = t.match(/^(.+?\d.*?)\s+[-–—]\s+(.+)$/)
  if (dash && /[a-z]{2,}/i.test(dash[2]) && titleNumbers(dash[1]).length) t = dash[2].trim()
  // "Book 3 - Title", "03. Title"
  t = t.replace(/^\s*(?:book|bk|vol|volume)?\.?\s*#?\d{1,3}(?:\.\d+)?\s*[-–—.:)]+\s*/i, '').trim()
  return /[a-z0-9]/i.test(t) ? t : original
}

/** Further title + author searches when the first one finds no confident match */
const MAX_EXTRA_SEARCHES = 8
/** Keyword searches ("title author", typo tolerant) when no title search finds anything */
const MAX_KEYWORD_SEARCHES = 2

/**
 * A title for a search without the decorations a search engine stumbles on: bracketed tags, a repeated article, a
 * leading book number, a short all-caps series code ("ZA - ", "HP07: "). The scorer still compares the full title.
 */
function tidySearchTitle(title) {
  const t = String(title || '')
    .replace(/\s*\[[^\]]*\]\s*/g, ' ')
    .replace(REPEATED_WORD, '$1')
    .replace(/^\s*[A-Z]{2,5}\s*\d{0,3}\s*(?::|\s[-–—])\s*(?=\S)/, '')
    .replace(/^\s*\d{1,3}\s+(?=[a-z])/i, '')
    .replace(/\s+/g, ' ')
    .trim()
  return searchTitleFor({ title: t })
}

/**
 * The title + author searches to try after the first one (searchTitleFor + the author field) found no confident
 * match: tidied titles and the other local titles, with the author field's names, the other local author records and
 * the narrators (swapped fields). Pairs that change less come first.
 *
 * @param {ScoringItem} item
 * @returns {{searches: {title: string, author: string}[], titles: string[], authors: string[]}}
 */
function searchQueriesFor(item) {
  const firstTitle = searchTitleFor(item)
  const firstAuthor = item.authors.join(', ')
  const titles = uniqueStrings([tidySearchTitle(item.title), firstTitle, ...(item.altTitles || []).map(tidySearchTitle)]).filter((t) => /[a-z]{2,}/i.test(t))
  const realNames = (names) => splitCredits(names).filter((n) => !isNotAName(n, item))
  const authors = uniqueStrings([firstAuthor, realNames(item.authors).join(', '), ...realNames(item.authors), ...(item.altAuthors || []).map((names) => realNames(names).join(', ')), ...realNames(item.narrators)])
  const pairs = []
  for (const [ti, title] of titles.entries()) {
    for (const [ai, author] of authors.entries()) {
      if (title === firstTitle && author === firstAuthor) continue
      pairs.push({ title, author, rank: ti + ai })
    }
  }
  pairs.sort((a, b) => a.rank - b.rank)
  return { searches: pairs.slice(0, MAX_EXTRA_SEARCHES).map(({ title, author }) => ({ title, author })), titles, authors }
}

/**
 * A looked-up ASIN that is plainly another book: its title disagrees and so does the author or the length.
 *
 * @param {ReturnType<typeof scoreCandidate>} score
 * @returns {boolean}
 */
function isOtherBook(score) {
  return score.caps.includes(CAPS.TITLE.why) && (score.caps.includes(CAPS.AUTHOR.why) || score.caps.includes(CAPS.EDITION.why))
}

//
// Fork: the same book with another runtime (another edition, or a catalogue runtime that is not the audio's)
//

/** title and author similarity at which a candidate is the item's book whatever its runtime */
const SAME_BOOK = Object.freeze({ title: 0.95, author: 0.9 })
/** a narrator similarity from which the candidate is read by the item's narrator(s) */
const SAME_NARRATOR = 0.9

/** language tags (ISO 639-1/-2, English and native names) -> the language names Audible uses, lower case */
const LANGUAGE_ALIASES = Object.freeze({
  english: ['en', 'eng', 'english'],
  german: ['de', 'deu', 'ger', 'german', 'deutsch'],
  french: ['fr', 'fra', 'fre', 'french', 'français', 'francais'],
  italian: ['it', 'ita', 'italian', 'italiano'],
  spanish: ['es', 'spa', 'spanish', 'español', 'espanol'],
  japanese: ['ja', 'jp', 'jpn', 'japanese']
})
const LANGUAGE_BY_TAG = new Map(Object.entries(LANGUAGE_ALIASES).flatMap(([name, tags]) => tags.map((t) => [t, name])))
/** the language each Audible store sells most, for an item without a language tag */
const REGION_LANGUAGE = Object.freeze({ us: 'english', uk: 'english', ca: 'english', au: 'english', in: 'english', de: 'german', fr: 'french', it: 'italian', es: 'spanish', jp: 'japanese' })

/**
 * @param {string|null} value - a language tag ("eng", "en-US", "English")
 * @returns {string|null} "english", "german", ...; other languages lower case as given; null when there is none
 */
function languageName(value) {
  if (typeof value !== 'string' || !value.trim()) return null
  const v = value.trim().toLowerCase()
  return LANGUAGE_BY_TAG.get(v) || LANGUAGE_BY_TAG.get(v.split(/[_-]/)[0]) || v
}

function isKnownLanguage(name) {
  return typeof name === 'string' && Object.hasOwn(LANGUAGE_ALIASES, name)
}

/**
 * Two language names that are both known (LANGUAGE_ALIASES) and not the same. A tag this file does not know ("English
 * (US)", "Englisch") never makes a candidate a translation.
 *
 * @param {string|null} a - languageName
 * @param {string|null} b - languageName
 * @returns {boolean}
 */
function differentLanguages(a, b) {
  return isKnownLanguage(a) && isKnownLanguage(b) && a !== b
}

/**
 * The language the item's audio is in: its language tag, else the one the library's Audible store sells.
 *
 * @param {ScoringItem} item
 * @param {string|null} region - the library's audnexus region
 * @returns {string|null}
 */
function expectedLanguage(item, region) {
  return isKnownLanguage(item?.language) ? item.language : REGION_LANGUAGE[region] || null
}

/**
 * The item's book (title and author agree, nothing but the runtime capped) held back by its runtime alone: the duration
 * component is below full. Another edition of the book (another narrator, an abridgement, a re-release with extra
 * material), another store's edition, or an Audible catalogue runtime that is not the audio's (a pre-release
 * placeholder). A translation is not an edition: with a `language`, a candidate in another language never is the book.
 * The search for a fitting edition goes on (the edition's measured chapter runtime, the other stores of its language);
 * when none fits, the match waits for review as `other-edition`, never as a confident match.
 *
 * @param {ReturnType<typeof scoreCandidate>} score
 * @param {string|null} [language] - expectedLanguage of the item
 * @returns {boolean}
 */
function isSameBookOtherRuntime(score, language = null) {
  const c = score?.components
  if (!c) return false
  if (differentLanguages(language, score.language)) return false
  return (
    c.title !== null &&
    c.title >= SAME_BOOK.title &&
    c.author !== null &&
    c.author >= SAME_BOOK.author &&
    c.duration !== null &&
    c.duration < 1 &&
    (score.caps || []).every((why) => why === CAPS.EDITION.why)
  )
}

/**
 * An edition whose runtime is within the EDITION cap of the audio's (15 %): the audio is the book, read again, with
 * other front or back matter, or re-released. Further off, the runtime itself says more than "another edition" (an
 * abridgement, or audio that is missing a large part: Nemesis Games 471 of 1087 min), so the review keeps the plain
 * low-confidence reason, or says audio-incomplete when the files also leave a part out (audioCompleteness).
 *
 * @param {ReturnType<typeof scoreCandidate>} score - a candidate for which isSameBookOtherRuntime holds
 * @returns {boolean}
 */
function isCloseEdition(score) {
  return typeof score?.durationDiffPct === 'number' && score.durationDiffPct <= CAPS.EDITION.overPct
}

/**
 * Audible stores that sell the editions of a language. The same English audiobook is often a separate product in each
 * store, and a store can carry an edition the others do not (a UK recording, the original release of a book the US
 * store only sells re-released). Languages not listed: no other store is searched.
 */
const STORES_BY_LANGUAGE = Object.freeze({
  english: Object.freeze(['us', 'uk', 'ca', 'au', 'in']),
  german: Object.freeze(['de']),
  french: Object.freeze(['fr', 'ca']),
  italian: Object.freeze(['it']),
  spanish: Object.freeze(['es']),
  japanese: Object.freeze(['jp'])
})

/**
 * @param {string|null} language - the candidate's language ("English", "english")
 * @returns {string[]} audnexus regions
 */
function storesForLanguage(language) {
  const name = languageName(language)
  return name ? [...(STORES_BY_LANGUAGE[name] || [])] : []
}

/**
 * What the review says about the closest edition of the book when none fits the audio.
 *
 * @param {ScoringItem} item
 * @param {ReturnType<typeof scoreCandidate>} score - a candidate for which isSameBookOtherRuntime holds
 * @returns {{asin: string|null, title: string, narrator: string|null, runtimeMin: number|null, audioMin: number|null, diffPct: number|null, sameNarrator: 'same'|'other'|'unknown'}}
 */
function otherEditionOf(item, score) {
  const n = score.components.narrator
  return {
    asin: score.asin,
    title: score.title,
    narrator: score.narrator,
    runtimeMin: score.durationMin,
    audioMin: item.durationSec ? Math.round((item.durationSec / 60) * 10) / 10 : null,
    diffPct: score.durationDiffPct,
    sameNarrator: n === null || n === undefined ? 'unknown' : n >= SAME_NARRATOR ? 'same' : 'other'
  }
}

module.exports = {
  WEIGHTS,
  CAPS,
  MAX_CANDIDATES,
  KEEP_CANDIDATES,
  AMBIGUOUS_POINTS,
  MAX_EXTRA_SEARCHES,
  MAX_KEYWORD_SEARCHES,
  itemForScoring,
  localMetadataSources,
  searchQueriesFor,
  tidySearchTitle,
  titleVariants,
  titleNumbers,
  scoreCandidate,
  pickMatch,
  isTranslationOf,
  regionForLocale,
  fileRegionOf,
  isBlurbSubtitle,
  searchTitleFor,
  isOtherBook,
  SAME_BOOK,
  SAME_NARRATOR,
  STORES_BY_LANGUAGE,
  REGION_LANGUAGE,
  languageName,
  expectedLanguage,
  isSameBookOtherRuntime,
  isCloseEdition,
  storesForLanguage,
  otherEditionOf
}
