/**
 * Chapter snap speech check (options.verify = true): what Whisper hears around each proposed start.
 *
 * Fills each snap chapter's `speech` with {before, after, heading, late, early, heard}, using the rules of the
 * unraid/scripts verify-report.ps1 (with the Tokens normaliser from build-chapters.ps1):
 * - LATE: the chapter's heading words are heard at the end of the before-clip (last 8 words) and the after-clip
 *   does not start with them (first 3 words)
 * - EARLY: the heading is in the after-clip (first 25 words) but more than 5 words in
 * - heading: the heading words are in the after-clip at most 5 words in, as whole words with the title's stop words
 *   ignored (the start looks right), or for "Chapter N ..." the number N alone as the first word; not EARLY
 * - heard (not in the script, additive): a spoken heading such as "Chapter 3", "Part 2" or "Prologue" starting within
 *   the first 5 words of the after-clip, normalised (number words and roman numerals become digits), whatever the
 *   title is; a number read out alone as the first clause ("One. I've been called...") is heard as "Chapter 1";
 *   null when none is heard, and null when the start is LATE or EARLY (the clip may hold the neighbouring
 *   chapter). Clients may offer it as the chapter title.
 * LATE and EARLY only apply to titles that start with chapter/prologue/epilogue/interlude/part, as in the script.
 *
 * Two deliberate differences from the script, which compares substrings of the joined tokens:
 * - title words are matched against the transcript as whole words ("Chapter 1" is not heard in "chapter 12")
 * - title words are tolerant to spelling (Whisper writes "Clare" for "Claire", "Ava" for "Eva", "Emmy" for "Emmie",
 *   "Sibyl" for "Sybil"; no matching by sound, see spellingKey),
 *   to words run together or split up ("Dreamhouse" for "Dream House") and to number forms ("11th" / "Eleventh",
 *   "1981 to 1982" / "1981-1982"): see tokens, tokenMatch and findTokens. Numbers always match exactly, and so does
 *   the heading word of a heading title ("chapter", "part"): only the words after it (the name in "Interlude Quasar")
 *   are tolerant. LATE, EARLY and heading use the same matcher. A longer named title also counts when most of its
 *   words are heard (titleMostlyHeard), and "Chapter N: Name" / "Part N: Name" when the narrator leaves the heading
 *   word out ("2. Jet") or Whisper garbles it ("After 14. Present day.").
 * - expected (not in the script, additive): false for front and back matter titles (Dedication, Epigraph, Opening
 *   Credits, About the Author, ...) that narrators often do not read out, so a heading not heard there is no reason
 *   to look at the start. Clients that predate it treat every chapter as expected.
 *
 * Speech never moves a start (that is the snap rule's job). It may only lower confidence: LATE or EARLY -> low.
 */

const chapterbotClient = require('./chapterbotClient')
const Logger = require('../Logger')

/** Starts per /v1/verify request (the sidecar allows 100; smaller batches keep each request short) */
const BATCH_SIZE = 5
/** Starts checked per snap request; the rest get speech: null and a warning */
const MAX_VERIFY_STARTS = 15
/**
 * Budget for the whole snap request (silence snap + speech check), counted from createVerifier(), which the
 * controller calls just before the snap runs. The request is synchronous, so it has to fit under a reverse proxy's
 * default 60 s read timeout (nginx), like chapterSnapRunner's DEADLINE_MS.
 */
const VERIFY_DEADLINE_MS = 55000
/** Rough sidecar cost, used to size each batch to the time left (3 starts took 8 s on real audio) */
const EST_MS_PER_START = 3000
const EST_MS_PER_REQUEST = 2000
const BEFORE_SEC = 8
const AFTER_SEC = 10
const MAX_TEXT = 1000

const NUMBER_WORDS = Object.freeze({
  one: 1,
  two: 2,
  three: 3,
  four: 4,
  five: 5,
  six: 6,
  seven: 7,
  eight: 8,
  nine: 9,
  ten: 10,
  eleven: 11,
  twelve: 12,
  thirteen: 13,
  fourteen: 14,
  fifteen: 15,
  sixteen: 16,
  seventeen: 17,
  eighteen: 18,
  nineteen: 19,
  twenty: 20,
  thirty: 30,
  forty: 40,
  fifty: 50,
  sixty: 60,
  seventy: 70,
  eighty: 80,
  ninety: 90
})
const HEADING_WORD_RE = /^(chapter|prologue|epilogue|interlude|part)$/
const TITLE_STOP = new Set(['the', 'a', 'of'])
/** heard: the heading word has to start within this many words of the after-clip */
const HEARD_MAX_LEAD_WORDS = 5
/** heard: spoken headings that need a number after them, and ones that stand alone */
const HEARD_NUMBERED = Object.freeze({ chapter: 'Chapter', part: 'Part' })
const HEARD_NAMED = Object.freeze({ prologue: 'Prologue', prolog: 'Prologue', epilogue: 'Epilogue', epilog: 'Epilogue', interlude: 'Interlude' })
/** A named heading word one letter off (GARBLED_NAMED_MIN_LENGTH letters or more, its first GARBLED_NAMED_PREFIX the same) */
const GARBLED_NAMED_MIN_LENGTH = 6
const GARBLED_NAMED_PREFIX = 4

/**
 * The named heading word ("prologue", "epilogue", "interlude") a transcript word is one letter off from, or null.
 * Whisper writes a "Prologue." read on its own as "Prolong." (This Inevitable Ruin: base.en heard the narrator's
 * "Prologue." as "Prolong." in three of four clips around the start). Callers only take it for a word said as a
 * clause of its own (clause punctuation right after it): "prolong" in prose runs on into its object ("to prolong the
 * agony"), and no other word is one letter off these spellings.
 *
 * @param {string} w - lower case transcript word
 * @returns {string|null} the heading word as tokens spells it ("prologue")
 */
function garbledNamedHeading(w) {
  if (!w || w.length < GARBLED_NAMED_MIN_LENGTH || w in HEARD_NAMED || !/^[a-z]+$/.test(w)) return null
  for (const spelling of Object.keys(HEARD_NAMED)) {
    if (w.slice(0, GARBLED_NAMED_PREFIX) !== spelling.slice(0, GARBLED_NAMED_PREFIX)) continue
    if (editDistance(w, spelling) === 1) return HEARD_NAMED[spelling].toLowerCase()
  }
  return null
}
/** A well-formed roman numeral from 1 to 399, so words like "civil" or "mix" are not read as numbers */
const ROMAN_RE = /^(?=[ivxlc])c{0,3}(xc|xl|l?x{0,3})(ix|iv|v?i{0,3})$/

/** A lone "i" is the numeral 1 only after these words ("Part I"); anywhere else it is the pronoun */
const LONE_I_AFTER = new Set(['chapter', 'part', 'book', 'volume'])

function romanToInt(r) {
  const v = { i: 1, v: 5, x: 10, l: 50, c: 100 }
  let n = 0
  let prev = 0
  for (let k = r.length - 1; k >= 0; k--) {
    const c = v[r[k]]
    if (c < prev) n -= c
    else {
      n += c
      prev = c
    }
  }
  return n
}

/** Ordinal words, as numbers ("the eleventh" / "11th" / "11") */
const ORDINAL_WORDS = Object.freeze({
  first: 1,
  second: 2,
  third: 3,
  fourth: 4,
  fifth: 5,
  sixth: 6,
  seventh: 7,
  eighth: 8,
  ninth: 9,
  tenth: 10,
  eleventh: 11,
  twelfth: 12,
  thirteenth: 13,
  fourteenth: 14,
  fifteenth: 15,
  sixteenth: 16,
  seventeenth: 17,
  eighteenth: 18,
  nineteenth: 19,
  twentieth: 20,
  thirtieth: 30
})
/**
 * Abbreviated months, spelled out in full only next to a number ("Dec. 25" / "December 25th"), so a name such as "Jan"
 * or "Dec" is not heard in "January" or "December". An abbreviation becomes the full word, never the other way round
 * ("Jane" is not heard in "January" read as "jan").
 */
const MONTH_ABBREVIATIONS = Object.freeze({
  jan: 'january',
  feb: 'february',
  mar: 'march',
  apr: 'april',
  jun: 'june',
  jul: 'july',
  aug: 'august',
  sep: 'september',
  sept: 'september',
  oct: 'october',
  nov: 'november',
  dec: 'december'
})
/**
 * One spelling for words that titles abbreviate and narrators read in full, or Whisper spells two ways: "(cont." /
 * "Continuing", "Prolog" / "Prologue", "Mister" / "Mr".
 */
const CANONICAL_WORDS = Object.freeze({
  cont: 'continued',
  continuing: 'continued',
  contd: 'continued',
  prolog: 'prologue',
  epilog: 'epilogue',
  mister: 'mr',
  missus: 'mrs',
  doctor: 'dr'
})
/** Month names, as tokens() spells them; only ever matched by themselves ("Julie" is not "July", "Augusta" not "August") */
const MONTH_NAMES = new Set(['january', 'february', 'march', 'april', 'may', 'june', 'july', 'august', 'september', 'october', 'november', 'december'])
/** "1981 to 1982" is the range "1981-1982" */
const RANGE_WORDS = new Set(['to', 'through', 'thru', 'till', 'until'])

/**
 * Text with accents taken off its letters ("Lübeck" -> "Lubeck"), so an accented letter does not split a word in two
 * ("l" + "beck", where the lone "l" would be read as the roman numeral 50).
 *
 * @param {string} s
 * @returns {string}
 */
function plainLetters(s) {
  return String(s || '')
    .normalize('NFD')
    .replace(/[\u0300-\u036f]/g, '')
}

/**
 * Lower case words (accents dropped, apostrophes dropped, anything else non-alphanumeric splits words), each with
 * whether clause punctuation follows it.
 *
 * @param {string} s
 * @returns {{w: string, stop: boolean}[]}
 */
function rawWords(s) {
  const str = plainLetters(s)
    .toLowerCase()
    .replace(/[’']/g, '')
    // a thousands separator is part of the number ("2,817 Weeks" is read and transcribed "2817 weeks")
    .replace(/(\d),(?=\d{3}(?!\d))/g, '$1')
  const found = []
  const re = /[a-z0-9]+/g
  let m
  while ((m = re.exec(str))) found.push({ w: m[0], start: m.index, end: m.index + m[0].length })
  return found.map((f, k) => ({ w: f.w, stop: /[.,;:!?…—–]/.test(str.slice(f.end, k + 1 < found.length ? found[k + 1].start : str.length)) }))
}

/**
 * A number below 100 read out from arr[k] ("seven", "twenty one"), as tokens reads it.
 *
 * @param {{w: string, stop: boolean}[]} arr - from rawWords
 * @param {number} k
 * @returns {{n: number, last: number}|null} last: index of its last word
 */
function smallNumberAt(arr, k) {
  const w = arr[k] && arr[k].w
  if (!(w in NUMBER_WORDS)) return null
  const next = arr[k + 1] && arr[k + 1].w
  if (NUMBER_WORDS[w] >= 20 && !arr[k].stop && next in NUMBER_WORDS && NUMBER_WORDS[next] < 10) return { n: NUMBER_WORDS[w] + NUMBER_WORDS[next], last: k + 1 }
  return { n: NUMBER_WORDS[w], last: k }
}

/**
 * The rest of a number read out with "hundred" or "thousand" after the number words that end at arr[last] (worth n):
 * "one hundred", "one hundred and two", "two thousand twelve", "three thousand four hundred". Never across clause
 * punctuation ("One. Hundreds of them" stays "1").
 *
 * @param {{w: string, stop: boolean}[]} arr - from rawWords
 * @param {number} last
 * @param {number} n
 * @returns {{n: number, last: number}|null} null when no "hundred" or "thousand" follows
 */
function largeNumberAt(arr, last, n) {
  const at = (k) => (arr[k] ? arr[k].w : undefined)
  // "<n> hundred [and] [<rest>]" from arr[last] on
  const hundreds = (value, end) => {
    if (!(value > 0 && value < 100) || arr[end].stop || at(end + 1) !== 'hundred') return null
    let k = end + 2
    end++
    if (!arr[end].stop && at(k) === 'and' && !arr[k].stop && at(k + 1) in NUMBER_WORDS) k++
    const rest = arr[k - 1].stop ? null : smallNumberAt(arr, k)
    return rest ? { n: value * 100 + rest.n, last: rest.last } : { n: value * 100, last: end }
  }
  let used = false
  let cur = { n, last }
  const h = hundreds(n, last)
  if (h) {
    cur = h
    used = true
  }
  if (cur.n < 1000 && !arr[cur.last].stop && at(cur.last + 1) === 'thousand') {
    const thousands = cur.n * 1000
    let end = cur.last + 1
    let k = end + 1
    if (!arr[end].stop && at(k) === 'and' && !arr[k].stop && at(k + 1) in NUMBER_WORDS) k++
    let rest = arr[k - 1].stop ? null : smallNumberAt(arr, k)
    if (rest) rest = hundreds(rest.n, rest.last) || rest
    cur = rest ? { n: thousands + rest.n, last: rest.last } : { n: thousands, last: end }
    used = true
  }
  return used ? cur : null
}

/**
 * Port of build-chapters.ps1 Tokens: lower case, apostrophes dropped, anything else non-alphanumeric is a space,
 * number words ("twenty one" -> "21", but not across clause punctuation: "Twenty. Two days later" is "20", "2"),
 * ordinals ("eleventh", "11th" -> "11th"; in a date, next to a month, the plain number: "June 2nd", "the second of
 * June" -> "2", so "June 2nd" is "June 2"; an ordinal is never its cardinal elsewhere: "First Day" is not heard in "One
 * day"; an ordinal word right after "chapter", "part", "book" or "volume" stays a word: "Chapter Second Thoughts" is
 * not "Chapter 2"), roman numerals ("xii" -> "12", a lone "i" only after "chapter", "part", "book" or "volume"),
 * leading zeros, abbreviated months next to a number (MONTH_ABBREVIATIONS), spelling variants (CANONICAL_WORDS), and a
 * range read out ("1981 to 1982" -> "1981", "1982") normalised. Numbers read with "hundred" or "thousand" are one number
 * ("One Hundred Years" -> "100", "two thousand twelve" -> "2012"), a thousands separator is part of the number
 * ("2,817" -> "2817"), and a roman numeral right after a number is a word ("Chapter 9 - Liv" -> "chapter", "9", "liv").
 * With `garbledHeadings`, a named heading word Whisper wrote one letter off and said as a clause of its own
 * ("Prolong.") is that heading word (garbledNamedHeading): only where a heading is listened for, so a title or prose
 * word is never respelled.
 *
 * @param {string} s
 * @param {{garbledHeadings?: boolean}} [opts]
 * @returns {string[]}
 */
function tokens(s, { garbledHeadings = false } = {}) {
  const arr = rawWords(s)
  const at = (k) => (arr[k] ? arr[k].w : undefined)
  const isNum = (x) => x !== undefined && (/^\d/.test(x) || x in NUMBER_WORDS || x in ORDINAL_WORDS)
  const isMonth = (x) => x !== undefined && (MONTH_NAMES.has(x) || x in MONTH_ABBREVIATIONS)
  // an ordinal from arr[from] to arr[to]: the plain number in a date (a month within two words), else "<n>th"
  const ordinal = (n, from, to) => (isMonth(at(from - 1)) || isMonth(at(from - 2)) || isMonth(at(to + 1)) || isMonth(at(to + 2)) ? String(n) : `${n}th`)
  const out = []
  for (let i = 0; i < arr.length; i++) {
    const w = arr[i].w
    if (w in NUMBER_WORDS) {
      let n = NUMBER_WORDS[w]
      const from = i
      // "twenty one", "twenty-first"; never across a full stop or comma
      if (n >= 20 && !arr[i].stop && at(i + 1) in NUMBER_WORDS && NUMBER_WORDS[at(i + 1)] < 10) {
        n += NUMBER_WORDS[at(i + 1)]
        i++
      } else if (n >= 20 && !arr[i].stop && at(i + 1) in ORDINAL_WORDS && ORDINAL_WORDS[at(i + 1)] < 10) {
        n += ORDINAL_WORDS[at(i + 1)]
        i++
        out.push(ordinal(n, from, i))
        continue
      }
      // "one hundred", "one hundred and two", "two thousand twelve": the number they make ("A Guest for One Hundred
      // Years" is transcribed "a guest for 100 years"), never across clause punctuation
      const big = largeNumberAt(arr, i, n)
      if (big) {
        n = big.n
        i = big.last
      }
      out.push(String(n))
    } else if (w in ORDINAL_WORDS && !(i > 0 && LONE_I_AFTER.has(at(i - 1)))) {
      // "the eleventh", "June second"; but "Chapter Second Thoughts" is no "Chapter 2"
      out.push(ordinal(ORDINAL_WORDS[w], i, i))
    } else if ((ROMAN_RE.test(w) && w.length <= 7 && w !== 'i' && !(w.length > 1 && /^\d+$/.test(out[out.length - 1] || ''))) || (w === 'i' && i > 0 && LONE_I_AFTER.has(at(i - 1)))) {
      // a numeral right after a number is a name, not a second number: "Chapter 9 - Liv" (Liv, not 54)
      out.push(String(romanToInt(w)))
    } else {
      const m = w.match(/^0*(\d+)(st|nd|rd|th)?$/)
      const month = w in MONTH_ABBREVIATIONS && (isNum(at(i + 1)) || isNum(at(i - 1))) ? MONTH_ABBREVIATIONS[w] : null
      // a named heading word Whisper wrote one letter off, said as a clause of its own (garbledNamedHeading)
      const garbled = garbledHeadings && !m && !month && arr[i].stop ? garbledNamedHeading(w) : null
      if (m && m[2]) out.push(ordinal(Number(m[1]), i, i))
      else out.push(m ? m[1] || '0' : month || CANONICAL_WORDS[w] || garbled || w)
    }
  }
  // a range read out: "1981 to 1982"
  return out.filter((t, k) => !(RANGE_WORDS.has(t) && k > 0 && /^\d+$/.test(out[k - 1]) && /^\d+$/.test(out[k + 1] || '')))
}

/**
 * The words of a transcript for heardHeading: lower case (apostrophes dropped, anything else non-alphanumeric splits
 * words), each with whether clause punctuation (or the end of the text) follows it (`punct`: punctuation itself) and
 * whether it was capitalised.
 *
 * @param {string} text
 * @returns {{w: string, stop: boolean, punct: boolean, cap: boolean}[]}
 */
function headingWords(text) {
  const s = plainLetters(text).replace(/[’']/g, '')
  const found = []
  const re = /[A-Za-z0-9]+/g
  let m
  while ((m = re.exec(s))) found.push({ raw: m[0], start: m.index, end: m.index + m[0].length })
  return found.map((f, k) => {
    const sep = s.slice(f.end, k + 1 < found.length ? found[k + 1].start : s.length)
    const punct = /[.,;:!?…—–]/.test(sep)
    return { w: f.raw.toLowerCase(), stop: k + 1 === found.length || punct, punct, cap: /^[A-Z]/.test(f.raw), raw: f.raw, sep }
  })
}

/** Number words that can continue a number; one left over after the part spokenNumberAt reads means it misread it */
function isNumberWord(w) {
  return w in NUMBER_WORDS || w === 'hundred' || w === 'thousand' || w === 'million'
}

/**
 * The chapter number spoken at arr[i]: digits ("3", "03"), roman numerals ("xii", "i"), or number words up to the
 * hundreds ("twenty one", "one hundred and two"). Null when number words follow that it does not read ("one
 * thousand", "twenty twenty"), and for a one-letter numeral ("I", "V", "X") that runs on into prose ("Part I was"),
 * since a wrong number is worse than none.
 *
 * @param {{w: string, stop: boolean, cap: boolean}[]} arr - from headingWords
 * @param {number} i
 * @returns {number|null}
 */
function spokenNumberAt(arr, i) {
  const span = spokenNumberSpan(arr, i)
  return span ? span.n : null
}

/**
 * spokenNumberAt with where the number ends: {n, end}, end being the index of the first word after it.
 *
 * @param {{w: string, stop: boolean, cap: boolean}[]} arr - from headingWords
 * @param {number} i
 * @returns {{n: number, end: number}|null}
 */
function spokenNumberSpan(arr, i) {
  if (!arr[i]) return null
  const w = arr[i].w
  if (/^\d{1,4}$/.test(w)) return Number(w) ? { n: Number(w), end: i + 1 } : null
  if (ROMAN_RE.test(w)) {
    if (w.length > 1) return { n: romanToInt(w), end: i + 1 }
    // a lone "i" is usually the pronoun: a numeral only at a clause boundary or before a new capitalised word
    const next = arr[i + 1]
    const boundary = arr[i].stop || (next.cap && next.w !== 'i')
    return boundary ? { n: romanToInt(w), end: i + 1 } : null
  }
  if (!(w in NUMBER_WORDS)) return null

  const at = (k) => (arr[k] ? arr[k].w : undefined)
  let n = NUMBER_WORDS[w]
  let k = i + 1
  if (n < 10 && !arr[i].stop && at(k) === 'hundred') {
    n *= 100
    k++
    if (!arr[k - 1].stop && at(k) === 'and' && at(k + 1) in NUMBER_WORDS) k++
    if (!arr[k - 1].stop && at(k) in NUMBER_WORDS && NUMBER_WORDS[at(k)] < 100) {
      const rest = NUMBER_WORDS[at(k)]
      n += rest
      k++
      if (rest >= 20 && !arr[k - 1].stop && at(k) in NUMBER_WORDS && NUMBER_WORDS[at(k)] < 10) {
        n += NUMBER_WORDS[at(k)]
        k++
      }
    }
  } else if (n >= 20 && !arr[i].stop && at(k) in NUMBER_WORDS && NUMBER_WORDS[at(k)] < 10) {
    n += NUMBER_WORDS[at(k)]
    k++
  }
  // the last word read ends the number unless more number words run on from it
  if (!arr[k - 1].stop && isNumberWord(at(k))) return null
  return { n, end: k }
}

/** Words a spoken number can be made of ("one hundred and two") */
const BARE_NUMBER_WORD_RE = /^(\d{1,3}|and|hundred)$/
/** A bare number heading is at most this many words ("one hundred and twenty one") */
const BARE_NUMBER_MAX_WORDS = 5

/**
 * A chapter number read out on its own as the first words of the clip, ending at clause punctuation: "One. I've been
 * called a thief" or "84. As you know" -> "Chapter 84" (Peck & Peck's narrator never says "Chapter"). Only digits and
 * number words up to the hundreds; never a one-letter roman numeral ("I. I've" is the pronoun), and not a number
 * that runs on into the sentence ("One day, ...", "Two of them").
 *
 * @param {{w: string, stop: boolean, cap: boolean}[]} arr - from headingWords
 * @returns {string|null}
 */
function bareNumberHeading(arr) {
  if (!arr.length) return null
  let end = -1
  for (let k = 0; k < Math.min(arr.length, BARE_NUMBER_MAX_WORDS); k++) {
    const w = arr[k].w
    if (!(w in NUMBER_WORDS) && !BARE_NUMBER_WORD_RE.test(w)) return null
    if (arr[k].stop) {
      end = k
      break
    }
  }
  if (end < 0 || arr[end].w === 'and' || arr[0].w === 'and' || arr[0].w === 'hundred') return null
  // digits stand alone ("84."); "2 3." is not one number
  if (arr.slice(0, end + 1).some((x) => /^\d/.test(x.w)) && end !== 0) return null
  // the clause has to be the whole number (spokenNumberAt reads it and nothing is left over)
  const n = spokenNumberAt(arr, 0)
  if (!n || n > 399) return null
  // "1967." is a year, not a chapter number (digits only up to 3 digits, see BARE_NUMBER_WORD_RE)
  return `Chapter ${n}`
}

/** "End of chapter two", "the end of part one": a heading word right after these closes the previous chapter */
const HEARD_CLOSING = new Set(['of', 'end'])
/**
 * "An excerpt from Chapter 1 of The Tactical Guide", "see chapter three", "in Chapter 2 we saw": a heading word right
 * after these is a chapter the text quotes or refers to, not this one's heading (Onyx Storm opens its chapters with
 * in-world excerpts, "An excerpt from Chapter 3, The Codex", read before the chapter's own number)
 */
const HEARD_REFERENCE = new Set(['from', 'see', 'in'])
/** A decimal number ("6.5243", "3.5 billion") is not a number read out alone: digits right after the point */
const DECIMAL_START_RE = /^[\s"“]*\d+[.,]\d/

/**
 * A spoken heading at the start of the after-clip, normalised: "Chapter Twenty-One. The rain" -> "Chapter 21",
 * "Part Two" -> "Part 2", "Prologue" -> "Prologue". Only counts when the heading word is one of the first
 * HEARD_MAX_LEAD_WORDS words, so a short lead-in ("Heat two of seven. Chapter three.") is allowed but prose that
 * mentions a chapter later is not. "Chapter" or "Part" without a number after it is not a heading, and neither is
 * the previous chapter's closing line ("End of chapter two. Chapter three." -> "Chapter 3").
 *
 * @param {string} after - transcript of the clip after the start
 * @param {{bare?: boolean, lead?: number, garbled?: boolean}} [opts] - bare: false ignores a number read out alone; lead: the
 *   heading word has to be one of this many first words (1: the clip opens with the heading); garbled: false ignores a
 *   named heading word one letter off ("Prolong." for "Prologue.", garbledNamedHeading)
 * @returns {string|null}
 */
function heardHeading(after, { bare = true, lead = HEARD_MAX_LEAD_WORDS, garbled: allowGarbled = true } = {}) {
  const arr = headingWords(after)
  // a sentence of its own: "One." / "84:" / the whole clip; "Seven, she said" is speech
  const bareHeard = bare && /^[\s"“]*[A-Za-z0-9][A-Za-z0-9 \-–']*?(?:[.:!?]|\s*$)/.test(String(after || '')) && !DECIMAL_START_RE.test(String(after || '')) ? bareNumberHeading(arr) : null
  if (bareHeard) return bareHeard
  const limit = Math.min(arr.length, lead)
  for (let i = 0; i < limit; i++) {
    const w = arr[i].w
    if (i > 0 && (HEARD_CLOSING.has(arr[i - 1].w) || HEARD_REFERENCE.has(arr[i - 1].w))) continue
    if (w in HEARD_NAMED) return HEARD_NAMED[w]
    // "Prolong." for "Prologue.": one letter off, said as a clause of its own (garbledNamedHeading)
    const garbled = allowGarbled && arr[i].punct ? garbledNamedHeading(w) : null
    if (garbled) return HEARD_NAMED[garbled]
    if (w in HEARD_NUMBERED) {
      const n = spokenNumberAt(arr, i + 1)
      if (n) return `${HEARD_NUMBERED[w]} ${n}`
      // "Part Zero" / "Chapter 0. 7 August 1944." (a book whose numbering starts at zero)
      if (arr[i + 1] && /^(0|zero)$/.test(arr[i + 1].w) && (arr[i + 1].stop || !isNumberWord(arr[i + 2]?.w || ''))) return `${HEARD_NUMBERED[w]} 0`
    }
  }
  return null
}

/** Levenshtein distance (small strings only: title words against transcript words) */
function editDistance(a, b) {
  let prev = Array.from({ length: b.length + 1 }, (_, j) => j)
  for (let i = 1; i <= a.length; i++) {
    const cur = [i]
    for (let j = 1; j <= b.length; j++) {
      cur[j] = Math.min(prev[j] + 1, cur[j - 1] + 1, prev[j - 1] + (a[i - 1] === b[j - 1] ? 0 : 1))
    }
    prev = cur
  }
  return prev[b.length]
}

/** Spelling tolerance for title words of FUZZY_MIN_LENGTH letters or more: 1 - distance / longer length */
const FUZZY_MIN_SIMILARITY = 0.8
const FUZZY_MIN_LENGTH = 5
const VOWEL_RE = /^[aeiouy]$/
/**
 * Common short words that start with a vowel; never taken as a vowel-swapped spelling of a short title word
 * ("Over" is not heard in "Ever since", "End Game" not in "And game on").
 */
const FUZZY_NEVER_SHORT = new Set(
  [
    'add aid ail all and any are arm art ask ate awe aye eat ebb egg eke elf elk elm end era ere eve ewe eye ill imp inn',
    'ion ire its oak oar oat odd off oil old one opt orb ore our out owe own urn use able ache acre aged ages aims airs',
    'also ally ants away awry each earl ears ease east easy eats echo edge else ends even ever evil exit eyes idea idle',
    'inch info into iron isle item oath obey odds oily okay once ones only onto open oral ours outs oven over owed owes',
    'owns undo unit upon urge used user uses'
  ]
    .join(' ')
    .split(' ')
)

/**
 * The consonants of a word, as a fingerprint that spelling variants of a name share and near-miss common words do
 * not: vowels (and y) dropped, k read as c, doubled letters single ("Claire" / "Clare" -> "clr", "Katherine" /
 * "Catherine" -> "cthrn"; "Night" -> "nght" but "Right" -> "rght").
 *
 * @param {string} w
 * @returns {string}
 */
function consonantSkeleton(w) {
  return w
    .replace(/k/g, 'c')
    .replace(/[aeiouy]/g, '')
    .replace(/(.)\1+/g, '$1')
}

/**
 * The spelling rules of tokenMatch for two words without digits (see there).
 *
 * @param {string} heard
 * @param {string} want
 * @param {string} heardWord - the transcript word as heard, for FUZZY_NEVER_SHORT
 * @returns {boolean}
 */
function spellingMatch(heard, want, heardWord) {
  if (heard === want) return true
  // the plural or possessive of the title word ("Claire's" -> "claires")
  if (want.length >= 3 && heard === `${want}s`) return true
  const longer = Math.max(heard.length, want.length)
  if (longer < 3) return false
  if (longer < FUZZY_MIN_LENGTH) {
    if (heard.length !== want.length || FUZZY_NEVER_SHORT.has(heardWord)) return false
    return heard.slice(1) === want.slice(1) && VOWEL_RE.test(heard[0]) && VOWEL_RE.test(want[0])
  }
  // the plural or possessive of a spelling variant ("Clare's" for "Claire")
  const h = heard.endsWith('s') && !want.endsWith('s') ? heard.slice(0, -1) : heard
  if (similarSpelling(h, want)) return true
  // the spelling-normalised words (spellingKey) the same, for words of four letters or more, with no edit and no
  // plural on top: the normalising itself brings common words one letter from a name ("black" -> "blak" / "Blake")
  if (Math.min(heard.length, want.length) < SPELLING_KEY_MIN_LENGTH) return false
  return spellingKey(heard) === spellingKey(want) || nameEndingVariant(heard, want)
}

/**
 * The same name with its last sound written -y or -ie ("Emmy" / "Emmie", "Nelly" / "Nellie"): the same letters before
 * it, at least three and ending in two consonants. Only these two endings, so "mini" / "Minnie", "lorry" / "Lori",
 * "marry" / "Marie", "Mary" / "Marie" and "rosy" / "Rosie" stay apart.
 *
 * @param {string} heard
 * @param {string} want
 * @returns {boolean}
 */
function nameEndingVariant(heard, want) {
  const stem = (w) => (w.endsWith('ie') ? w.slice(0, -2) : w.endsWith('y') ? w.slice(0, -1) : null)
  const a = stem(heard)
  const b = stem(want)
  // the stem ends in two consonants ("Emm-", "Nell-", "Darc-"): "Mary" / "Marie" or "rosy" / "Rosie" stay apart
  return a !== null && a === b && a.length >= 3 && heard !== want && /[^aeiouy]{2}$/.test(a)
}

/** Same consonants (consonantSkeleton) and an edit distance similarity of at least FUZZY_MIN_SIMILARITY */
function similarSpelling(a, b) {
  if (consonantSkeleton(a) !== consonantSkeleton(b)) return false
  return 1 - editDistance(a, b) / Math.max(a.length, b.length) >= FUZZY_MIN_SIMILARITY
}

/** spellingKey only applies when both words have at least this many letters (never "Kate" / "cat") */
const SPELLING_KEY_MIN_LENGTH = 4

/**
 * A word with its spelling normalised where names are written two ways with the same letters said: "sch" / "sk"
 * ("Skool" / "School"), "ph" / "f" ("Sophia" / "Sofia"), "ck" / "k", "qu" / "kw" ("Quasar" / "Kwasar"), y / i
 * ("Sybil" / "Sibyl"), a first "au" as o ("Auberon" / "Oberon"). tokenMatch only takes two words whose keys are the
 * same, with no edit tolerance and no plural on top, so it is no sound match: any other letter still keeps words apart
 * ("Gordon" / "garden", "Pastor" / "pester", "Laura" / "lower", "Blake" / "black", "Grace" / "graze", "Rice" /
 * "rises", "Carroll" / "carol").
 *
 * @param {string} w - lower case letters
 * @returns {string}
 */
function spellingKey(w) {
  return w.replace(/sch/g, 'sk').replace(/ph/g, 'f').replace(/ck/g, 'k').replace(/qu/g, 'kw').replace(/^au/, 'o').replace(/y/g, 'i')
}

/**
 * How letters said one after the other sound, for spelledAsLettersAt only: spellingKey plus hard c as k, soft c and z
 * as s, doubled letters single and the name endings -ie / -y / -ey / -ee as one ("em" + "ee" -> "emi" = "Emmie").
 *
 * @param {string} w - lower case letters
 * @returns {string}
 */
function lettersSoundKey(w) {
  return spellingKey(w)
    .replace(/c(?=[ei])/g, 's')
    .replace(/c/g, 'k')
    .replace(/z/g, 's')
    .replace(/(?:ie|ei|ee|i)$/, 'i')
    .replace(/(.)\1+/g, '$1')
}

/** Words Whisper writes for a number of the same sound ("TO: ..." heard as "2.", "a year ago" for "1 Year Ago") */
const NUMBER_HOMOPHONES = Object.freeze({ to: '2', too: '2', for: '4', won: '1', a: '1', an: '1' })

/**
 * Whether a transcript word is the title word, allowing for how Whisper spells names but not for a different common
 * word that sounds alike:
 * - exact for numbers (any digit) and words of one or two letters
 * - a month name only as itself: never a name heard in a month or a month in a name ("Julie" / "July", "Augusta" /
 *   "August", "Jane" / "January")
 * - a plural or possessive of the title word ("Claire's" -> "claires", "chapters"); the singular of a plural title word
 *   only after the title's first word (singularHeard)
 * - three or four letters: only the first letter may differ, and only as one vowel for another ("Eva" / "Ava"), and
 *   not into a common word (FUZZY_NEVER_SHORT); "Run" / "ran", "Tom" / "Tim", "Part" / "port" stay apart
 * - five letters or more: the same consonants (consonantSkeleton) and a normalised edit distance similarity of at
 *   least FUZZY_MIN_SIMILARITY ("Claire" / "Clare", "Katherine" / "Catherine"); "Night" / "right", "Father" /
 *   "rather", "Letter" / "better" stay apart
 * - four letters or more: the same spellingKey, i.e. the same letters said written another way ("Emmy" / "Emmie",
 *   "Sibyl" / "Sybil", "School" / "Skool", "Oberon" / "Auberon"), with no edit tolerance on top
 * No matching by sound: names that Whisper hears with other letters ("Laura" / "Lora", "Moreno" / "Marino") are left to
 * a better transcript, since a sound rule also hears names in everyday words ("Kate" / "cat", "Rose" / "rows").
 *
 * @param {string} heard - token from the transcript
 * @param {string} want - token from the title
 * @returns {boolean}
 */
function tokenMatch(heard, want) {
  if (heard === want) return true
  if (!heard || !want) return false
  if (/\d/.test(heard) || /\d/.test(want)) return false
  if (MONTH_NAMES.has(heard) || MONTH_NAMES.has(want)) return false
  return spellingMatch(heard, want, heard)
}

/**
 * Whether a transcript word is the singular of a plural title word ("Author's note" for "Author's Notes"). Never for the
 * first title word: a surname such as "Wells", "Banks" or "Brooks" is not heard in "Well, ..." or "the bank".
 *
 * @param {string} heard
 * @param {string} want
 * @param {number} k - index of the title word
 * @returns {boolean}
 */
function singularHeard(heard, want, k) {
  return k > 0 && heard.length >= 3 && want === `${heard}s` && /^[a-z]+$/.test(heard) && !MONTH_NAMES.has(heard)
}

/** A title word may be heard as up to this many words, or several title words as one ("Dream House" / "Dreamhouse") */
const JOIN_MAX = 3
/** Words run together match with spelling tolerance only from this many letters, each part JOIN_PART_MIN or more */
const JOIN_FUZZY_MIN_LENGTH = 8
const JOIN_PART_MIN = 3

/**
 * Whether words run together (`parts`) are the word `other`: the same word, or a spelling variant of it (tokenMatch)
 * when the joined word is long and made of real parts ("Sibylvan Antwerp" for "sybilvanantwerp"), so a name is not
 * heard in a short word and the next ("Jane. It" is not "Janet", "Ken. It" not "Kent", "the ads" not "Thad").
 *
 * @param {string[]} parts
 * @param {string} other
 * @returns {boolean}
 */
function joinedMatch(parts, other) {
  const joined = parts.join('')
  if (joined === other) return true
  if (joined.length < JOIN_FUZZY_MIN_LENGTH || parts.some((t) => t.length < JOIN_PART_MIN || TITLE_STOP.has(t))) return false
  return tokenMatch(joined, other)
}

/**
 * How title word needle[k] is heard at hay[i]: as that word (tokenMatch, or its singular after the first title word:
 * singularHeard), as a number heard as a word of the same sound
 * (NUMBER_HOMOPHONES, not as the last title word), or as words run together or split up the
 * other way round ("Dreamhouse" for "Dream House", "customer service" for "customerservice", "bubble lating" for
 * "Bubblating"; see joinedMatch). Words with digits are never joined.
 *
 * @param {string[]} hay
 * @param {number} i
 * @param {string[]} needle
 * @param {number} k
 * @returns {{heard: number, title: number}[]} each way it matches: how many transcript and title words it takes
 */
function wordMatches(hay, i, needle, k) {
  const out = []
  if (i >= hay.length || k >= needle.length) return out
  if (tokenMatch(hay[i], needle[k]) || singularHeard(hay[i], needle[k], k)) out.push({ heard: 1, title: 1 })
  // a word of the same sound as a number ("to" and "2", "a" for "1"), only with more title words after it that have to
  // follow: a title that is a number alone is never heard in "to" or "a"
  else if (k + 1 < needle.length && (NUMBER_HOMOPHONES[hay[i]] === needle[k] || (NUMBER_HOMOPHONES[needle[k]] === hay[i] && !TITLE_STOP.has(needle[k]) && needle[k] !== 'an'))) out.push({ heard: 1, title: 1 })
  const alpha = (arr) => arr.every((t) => /^[a-z]+$/.test(t))
  for (let m = 2; m <= JOIN_MAX; m++) {
    const h = hay.slice(i, i + m)
    if (h.length === m && alpha(h) && alpha([needle[k]]) && joinedMatch(h, needle[k])) out.push({ heard: m, title: 1 })
    const t = needle.slice(k, k + m)
    if (t.length === m && alpha(t) && alpha([hay[i]]) && joinedMatch(t, hay[i])) out.push({ heard: 1, title: m })
  }
  return out
}

/**
 * Index of the first place in `hay` where the `needle` tokens follow one another (tokenMatch each, or run together or
 * split up, see wordMatches), or -1. With exactFirst the first needle token has to match exactly (a heading word such
 * as "chapter" or "part").
 *
 * @param {string[]} hay
 * @param {string[]} needle
 * @param {boolean} [exactFirst]
 * @returns {number}
 */
function findTokens(hay, needle, exactFirst = false) {
  if (!needle.length) return -1
  const from = (i, k) => k >= needle.length || wordMatches(hay, i, needle, k).some((m) => from(i + m.heard, k + m.title))
  for (let i = 0; i < hay.length; i++) {
    if (exactFirst ? hay[i] === needle[0] && from(i + 1, 1) : from(i, 0)) return i
  }
  return -1
}

/**
 * Whether title word k, not heard, fits the transcript word at hay[at] (titleMostlyHeard): there is none (the title
 * starts the clip), it is a later title word (k was left out), or it starts with the same letter (k was heard as
 * another spelling).
 *
 * @param {string[]} hay
 * @param {number} at
 * @param {string[]} title
 * @param {number} k
 * @returns {boolean}
 */
function missedWordFits(hay, at, title, k) {
  const h = hay[at]
  if (at < 0 || h === undefined) return true
  for (let j = k + 1; j < title.length; j++) if (wordMatches(hay, at, title, j).length) return true
  return h[0] === title[k][0] || oneLetterOff(h, title[k])
}

/** A long word heard with one letter changed, added or dropped ("Hollards" for "Pollard's") */
const ONE_LETTER_OFF_MIN_LENGTH = 6

function oneLetterOff(heard, want) {
  return /^[a-z]+$/.test(heard) && /^[a-z]+$/.test(want) && Math.min(heard.length, want.length) >= ONE_LETTER_OFF_MIN_LENGTH && editDistance(heard, want) === 1
}

/** A longer title is heard when most of its words are heard in order (titleMostlyHeard) */
const MOSTLY_MIN_WORDS = 3
/** ...skipping at most this many transcript words before each of them ("at" in an e-mail address read out) */
const MOSTLY_MAX_GAP = 2

/**
 * Where a title of MOSTLY_MIN_WORDS words or more is heard with at least two thirds of its words in order, starting
 * with its first or second word, and every number of the title heard: long titles such as e-mail addresses and letter
 * headings are read with a word changed or garbled ("TO: sybilvanantwerp@aol.com" / "2. Sibylvan Antwerp at AOL.com",
 * "Alias: Evie Porter: Four Months Ago" / "Alias, E.V. Porter, four months ago"). -1 when it is not.
 *
 * A title word not heard was either left out (the next transcript word is a later title word) or heard as a word with
 * the same first letter ("E.V." for "Evie", "Sibyl" for "Sybil"); a word with another first letter in its place is
 * another heading: "Rosalie Van Antwerp" is not "Sybil Van Antwerp", "to MD Watts at gmail.com" not
 * "TO: jameswlandy@gmail.com", "From Sibyl Van Antwerp at AOL.com" not "TO: sybilvanantwerp@aol.com".
 *
 * @param {string[]} hay - transcript tokens
 * @param {string[]} title - the title's tokens, stop words dropped
 * @param {number} maxLead - the title has to start within this many transcript words
 * @returns {number}
 */
function titleMostlyHeard(hay, title, maxLead) {
  const n = title.length
  if (n < MOSTLY_MIN_WORDS) return -1
  const need = Math.ceil((2 * n) / 3)
  for (let p = 0; p <= maxLead && p < hay.length; p++) {
    if (!wordMatches(hay, p, title, 0).length && !wordMatches(hay, p, title, 1).length) continue
    let i = p
    let hits = 0
    // a title word not heard may have been heard as up to JOIN_MAX other words ("Mansour E-Bass 850")
    let missed = 0
    for (let k = 0; k < n;) {
      let found = null
      for (let q = i; q <= i + MOSTLY_MAX_GAP + missed * JOIN_MAX && q < hay.length && !found; q++) {
        const m = wordMatches(hay, q, title, k)[0]
        if (m) found = { q, ...m }
      }
      if (found) {
        hits += found.title
        k += found.title
        i = found.q + found.heard
        missed = 0
      } else if (/^\d+(?:th)?$/.test(title[k])) {
        // a number of the title is never left out: "June 3, 2012" is another letter than "June 2, 2012"
        hits = -1
        break
      } else if (missed === 0 && !missedWordFits(hay, k === 0 ? p - 1 : i, title, k)) {
        hits = -1
        break
      } else {
        k++
        missed++
      }
    }
    if (hits >= need) return p
  }
  return -1
}

/**
 * Front and back matter that narrators often skip, as the start of a title's tokens (after a list index such as
 * "3. "). A chapter title that starts with one of these gets speech.expected = false.
 */
const UNSPOKEN_TITLE_STARTS = Object.freeze(
  [
    'dedication',
    'epigraph',
    'foreword',
    'preface',
    'acknowledgments',
    'acknowledgements',
    'acknowledgment',
    'acknowledgement',
    'opening credits',
    'end credits',
    'ending credits',
    'closing credits',
    'credits',
    'introduction',
    'copyright',
    'about the author',
    'about the authors',
    'about the narrator',
    'about the narrators',
    'also by',
    'praise for',
    'title page',
    'table of contents',
    'front matter',
    'back matter',
    'publishers note',
    'a note from the publisher',
    // Audible bonus tracks after the book: "Bonus: Interview with the author", "Bonus Material", "A Conversation with..."
    'bonus',
    'interview with',
    'an interview with',
    'author interview',
    'a conversation with',
    'conversation with',
    'in conversation with',
    'q a',
    'author q a',
    // publisher promos and closing lines after the credits (Hachette's "Raising Readers")
    'raising readers',
    'end of',
    'excerpt',
    'preview',
    'a preview',
    'sneak peek',
    'about the publisher',
    // notes and notices around the story, read without a heading ("Dear listener, while my books are all rom-coms...",
    // "A note before we begin. For recipes... download the accompanying PDF", "I wrote Hungerstone in a great deal of
    // anger..."), and the closing track of a production ("Outro")
    'authors note',
    'author note',
    'a note from the author',
    'note from the author',
    'content warning',
    'trigger warning',
    'content note',
    'disclaimer',
    'pdf',
    'accompanying pdf',
    'outro'
  ].map((t) => t.split(' '))
)

/** Front matter names that are also ordinary words ("Forward March", "Contents Under Pressure"): the whole title only */
const UNSPOKEN_WHOLE_TITLES = new Set(['forward', 'contents'])

/** A track or list index in front of a title: "3. ", "01 - ", "1 ", "Track 02 - " */
const TITLE_INDEX_RE = /^\s*(?:track\s*)?\d+(?:\s*[.:)\-–—]+\s*|\s+)(?=\S)/i

/**
 * Whether a chapter with this title is expected to have its heading read out: false for front and back matter
 * (see UNSPOKEN_TITLE_STARTS and UNSPOKEN_WHOLE_TITLES, also in the plural: "Epigraphs"), also behind a track index
 * ("01 - Dedication"), and for the rest of a section split in two ("Part 2: The Other, Continued": the list splits a
 * long section where the book has no heading, so nothing is read out there).
 *
 * @param {string} title
 * @returns {boolean}
 */
/** The rest of a section split in two: "Part 2: The Other, Continued", "Lucy (cont.)"; not "To Be Continued" */
const CONTINUED_TITLE_RE = /\S\s*(?:[,:;(\[]|\s[-–—])\s*(?:continued|cont\.?|contd\.?)\s*[)\]]?\s*$/i

function isHeadingExpected(title) {
  const tt = tokens(String(title || '').replace(TITLE_INDEX_RE, ''))
  if (!tt.length) return true
  if (tt.length === 1 && UNSPOKEN_WHOLE_TITLES.has(tt[0])) return false
  if (CONTINUED_TITLE_RE.test(String(title || ''))) return false
  return !UNSPOKEN_TITLE_STARTS.some((start) => start.length <= tt.length && start.every((w, k) => tt[k] === w || (k === start.length - 1 && tt[k] === `${w}s`)))
}

function words(s) {
  return String(s || '')
    .split(/\s+/)
    .filter(Boolean)
}

/**
 * Spoken credits and publisher lines: the section is back matter. This includes the publisher's notice that the
 * audiobook may not be used to train AI ("The publisher of this audiobook does not authorize the use or reproduction
 * of any part of this audiobook in any manner for the purpose of training artificial intelligence...")
 */
const CREDITS_SPEECH_RE = /\b(this has been an? [a-z ]{0,40}production|you('ve| have) been listening|audio production of|is available in print|visit [a-z0-9.]+\.com|does not authori[sz]e the use or reproduction|for the purpose of training artificial intelligence)\b/i

/**
 * Closing credits read out where a back matter section starts. The section has no heading, so its first words are what
 * the heading is for a chapter: "This has been Zodiac Academy 7, Heartless Sky, written by...", "This concludes the
 * reading of The Perfect Divorce", "That was Grim Tidings by B.K. Borsen. Read by...", "We hope you have enjoyed this
 * unabridged production of...", "The Island of Sea Women, a novel, was written by Lisa See. Read by...", or the
 * publisher's notice on training AI ("The publisher of this audiobook does not authorize the use or reproduction...").
 *
 * An opener ("This has been", "That was", ...) only counts with a credit in the first CREDITS_LEAD_WORDS words ("read
 * by", "production", "reading of"...), so the last lines of a story ("That was my night off. I sat ... listening to the
 * radio") are not credits; nor is a "written by" alone ("a newspaper article written by my wife"): it needs another
 * credit after it.
 */
const CREDITS_OPENER_RE = /^(?:this has been|this concludes|that (?:was|has been)|you(?:'ve| have) been listening to|thank you for listening to|thanks for listening to|(?:we|i) hope you(?:'ve| have) enjoyed|this audiobook is over)\b/
const CREDITS_OPENER_ANY_RE = /\b(?:this has been|this concludes|that (?:was|has been)|you(?:'ve| have) been listening to|thank you for listening to|thanks for listening to|(?:we|i) hope you(?:'ve| have) enjoyed|this audiobook is over)\b/
const CREDITS_MARKER_RE = /\b(?:(?:written|read|narrated|performed|produced|directed) by|production|audiobook|audio book|reading of|unabridged|copyright)\b/
/** Credits in the first sentence itself, wherever they start in it ("We hope you have enjoyed this <publisher> audio production") */
const CREDITS_SENTENCE_RE = /\b(?:audio production|production of|you(?:'ve| have) been listening to)\b/
/** "<Title>, a novel, was written by ..." in the first sentence, with another credit after it in the lead */
const CREDITS_WRITTEN_BY_RE = /\bwritten by\b/
const CREDITS_SECOND_RE = /\b(?:(?:read|narrated|performed|produced|directed) by|production|audiobook|copyright|unabridged)\b/
const CREDITS_LEAD_WORDS = 25
/** The credits read out before the start: they began earlier (the start is late, inside them) */
const CREDITS_BEFORE_RE = /\b(?:(?:written|read|narrated|performed|produced|directed) by|production|you(?:'ve| have) been listening|this has been|this concludes|hope you(?:'ve| have) enjoyed)\b/
const CREDITS_BEFORE_WORDS = 15
/** The publisher's notice on training AI: its first words, and any of it (heard before the start: the start is late) */
const NOTICE_START_RE = /\bdoes not authori[sz]e the use or reproduction\b/
const NOTICE_ANY_RE = /\b(?:publisher of this audiobook|does not authori[sz]e the use|reproduction of any part of this audiobook|training artificial intelligence)\b/
/** A narrator introducing themselves before the credits: "This is Jennifer Kim. We hope you've enjoyed..." */
const NARRATOR_INTRO_RE = /^this is(?: [^\s]+){1,4}$/

/** Lower case sentences of a transcript (Whisper's punctuation) */
function creditSentences(text) {
  return String(text || '')
    .replace(/[’‘]/g, "'")
    .toLowerCase()
    .split(/(?<=[.!?])\s+/)
    .map((s) => s.replace(/^[^a-z0-9]+/, '').trim())
    .filter(Boolean)
}

/**
 * Which kind of closing words open this transcript, or null: 'credits' (the narrator's or publisher's credits, see
 * CREDITS_OPENER_RE) or 'notice' (the notice on training AI). Only from the first sentence on (after a narrator's "This
 * is <name>."), never further in: a clip that starts with the last words of the story is not at the credits.
 *
 * @param {string} text - transcript of the clip after a start
 * @returns {'credits'|'notice'|null}
 */
function closingWordsAtStart(text) {
  const ss = creditSentences(text)
  if (!ss.length) return null
  const from = ss.length > 1 && NARRATOR_INTRO_RE.test(ss[0].replace(/[.!?,]+$/, '')) ? 1 : 0
  const first = ss[from]
  if (NOTICE_START_RE.test(first)) return 'notice'
  const lead = words(ss.slice(from).join(' ')).slice(0, CREDITS_LEAD_WORDS).join(' ')
  if (CREDITS_OPENER_RE.test(first) && CREDITS_MARKER_RE.test(lead)) return 'credits'
  // a credit later in the first sentence: not when an opener comes before it there, which is where the credits begin
  // (Whisper left out the full stop: "Only you this has been Cursed Fates, ..., written by")
  let marker = first.search(CREDITS_SENTENCE_RE)
  if (marker < 0) {
    const writtenBy = first.search(CREDITS_WRITTEN_BY_RE)
    const rest = lead.slice(lead.search(CREDITS_WRITTEN_BY_RE) + 'written by'.length)
    if (writtenBy >= 0 && CREDITS_SECOND_RE.test(rest)) marker = writtenBy
  }
  if (marker < 0) return null
  const opener = first.search(CREDITS_OPENER_ANY_RE)
  return opener > 0 && opener < marker ? null : 'credits'
}

/**
 * The closing credits (or the notice on training AI) begin right at this start: they open the clip after it
 * (closingWordsAtStart) and none of them is heard at the end of the clip before it (where they would have begun
 * earlier, the start being late inside them: "...This has been a Hachette Audio production of | The Goldfinch. Written
 * by Donna Tartt."). Nothing is said between the start and the credits, so the start sits in the gap between what came
 * before and the credits, as a heading heard right at a chapter start says.
 *
 * @param {string} before - transcript of the clip before the start
 * @param {string} after - transcript of the clip after the start
 * @returns {boolean}
 */
function creditsAtStart(before, after) {
  const kind = closingWordsAtStart(after)
  if (!kind) return false
  const tail = words(creditSentences(before).join(' ')).slice(-CREDITS_BEFORE_WORDS).join(' ')
  return !(kind === 'notice' ? NOTICE_ANY_RE : CREDITS_BEFORE_RE).test(tail)
}

/**
 * The closing words of a book, read where its last list entries start: the story's "The end." on its own, or the
 * credits ("This has been The Housemaid, written by Freida McFadden, narrated by...", "We hope you have enjoyed this
 * brilliant audio production", "You've been listening to..."). An opener only counts with a credit in the first
 * CLOSING_LEAD_WORDS words, so the last lines of a story ("This has been the longest night of my life") are not credits.
 */
const THE_END_RE = /^the end[.!]*$/
const CLOSING_OPENER_RE = /^(?:this has been|this concludes|(?:we|i) hope you(?:'ve| have)? enjoyed|you(?:'ve| have) been listening to|thank(?:s| you)(?: so much)? for listening)\b/
const CLOSING_CREDIT_RE = /\b(?:(?:written|read|narrated|performed|produced) by|production|audiobook|audio book|unabridged|copyright)\b/
const CLOSING_LEAD_WORDS = 25
/** Closing words that name a chapter or part are that chapter's outro, not the book's */
const CLOSING_CHAPTER_RE = /\b(?:chapter|part)\b/

/**
 * Whether the clip after a start opens with the book's closing words: "The end." as its first sentence, or the
 * credits from the first sentence on (see CLOSING_OPENER_RE).
 *
 * @param {string} after - transcript of the clip after a start
 * @returns {boolean}
 */
function bookClosingAtStart(after) {
  const ss = creditSentences(after)
  if (!ss.length) return false
  if (THE_END_RE.test(ss[0])) return true
  // "You have been listening to chapter twelve": the outro of a chapter, so the chapter began before this start
  if (CLOSING_CHAPTER_RE.test(ss[0])) return false
  return CLOSING_OPENER_RE.test(ss[0]) && CLOSING_CREDIT_RE.test(words(ss.join(' ')).slice(0, CLOSING_LEAD_WORDS).join(' '))
}

/**
 * Whether the clip before a start ends with the story's "The end." on its own: what starts there comes after the story.
 *
 * @param {string} before - transcript of the clip before a start
 * @returns {boolean}
 */
function storyEndedBefore(before) {
  const ss = creditSentences(before)
  return ss.length > 0 && THE_END_RE.test(ss[ss.length - 1])
}

/**
 * Whether the start of list entry `index` is in the list's closing run: every title after it is front or back matter
 * (isHeadingExpected), or there is none. The closing words of a book (bookClosingAtStart) say a start there is the
 * back matter's, whatever the list calls it ("Chapter 48" on "The end.", "Chapter 65" on the credits).
 *
 * @param {string[]} titles - chapter titles, by index
 * @param {number} index
 * @returns {boolean}
 */
function atListEnd(titles, index) {
  if (!Array.isArray(titles) || !Number.isInteger(index) || index < 0 || index >= titles.length) return false
  for (let k = index + 1; k < titles.length; k++) if (isHeadingExpected(titles[k])) return false
  return true
}

/** A part name before the chapter heading of a composite title ("The Joust - Chapter 5: My Queen") */
const COMPOSITE_RE = /^\s*(.*?\S)\s*(?:[-–—:,;]\s*)+(chapter\s+\S+.*)$/i
/** The part name is heard when it starts within this many words of the clip */
const COMPOSITE_PART_LEAD = 3

/**
 * The heading of a composite title, "<Part> - Chapter N: <Title>", heard at the start. Narrators often read an epigraph
 * between the part name and the chapter heading ("The joust. Not all that are lost are gone. Chapter 5. My Queen."), so
 * either is enough:
 * - the part name starts within the first COMPOSITE_PART_LEAD words, with at least half its words heard (spelling
 *   tolerant, see tokenMatch; "Feet of strength" for "Feats of Strength") and one of them five letters or longer, or
 *   every word for a short name ("The Hunt")
 * - "Chapter N" with the title's number anywhere in the opening 25 words (exact)
 *
 * @param {string} title
 * @param {string[]} afterTok - tokens of the first 25 words of the after clip
 * @returns {boolean}
 */
function compositeHeard(title, afterTok) {
  const m = String(title || '').match(COMPOSITE_RE)
  if (!m) return false
  const partTok = tokens(m[1]).filter((t) => !TITLE_STOP.has(t))
  const chapterTok = tokens(m[2]).slice(0, 2)
  if (!partTok.length || HEADING_WORD_RE.test(partTok[0]) || chapterTok[0] !== 'chapter' || !/^\d+$/.test(chapterTok[1] || '')) return false
  if (findTokens(afterTok, chapterTok, true) >= 0) return true
  const hay = afterTok.filter((t) => !TITLE_STOP.has(t))
  const part = partTok.slice(0, 4)
  for (let i = 0; i < COMPOSITE_PART_LEAD && i < hay.length; i++) {
    const window = hay.slice(i, i + part.length + 1)
    const hits = part.filter((w) => window.some((h) => tokenMatch(h, w)))
    // the part name has to start here
    if (!part.some((w) => tokenMatch(hay[i], w))) continue
    if (hits.length === part.length) return true
    if (hits.length * 2 >= part.length && hits.some((w) => w.length >= 5)) return true
  }
  return false
}

/** "Chapter" and "Part" need a number after them; the narrator may leave the word out or Whisper garble it */
const NUMBERED_HEADING_RE = /^(chapter|part)$/
/** The number of a heading read without its heading word starts within this many words of the clip */
const DROPPED_HEADING_LEAD = 2

/**
 * The words of a title that are matched against the speech: tokens, without a list index ("3. "), without stop words.
 * A title that is only the roman numeral "I" is the number 1 (a lone "i" is the pronoun anywhere else).
 *
 * @param {string} title
 * @returns {string[]}
 */
function titleTokens(title) {
  // digits written onto a word are split off the same way as in the speech ("part1" from a file name / "Part 1")
  const tt = tokens(unglueNumbers(String(title || '').replace(/^\s*\d+\.\s*/, ''))).filter((t) => !TITLE_STOP.has(t))
  return tt.length === 1 && tt[0] === 'i' ? ['1'] : tt
}

/**
 * Whether a transcript word can be the heading word ("chapter", "part") garbled by Whisper: it ends like it ("After" /
 * "Chapter", "Art" / "Part"), so a preposition or other short word before a number ("At 3. She ran") is not.
 *
 * @param {string} w - transcript word, lower case
 * @param {string} headingWord - "chapter" or "part"
 * @returns {boolean}
 */
function garbledHeadingWord(w, headingWord) {
  return w.length >= 3 && w.slice(-2) === headingWord.slice(-2)
}

/**
 * Whether the heading's number is read out at a clause of its own within the first DROPPED_HEADING_LEAD + 1 words, with
 * no other number before it: "You. After 30. Calvin brought me..." for "Chapter 30" (Whisper heard "Chapter" as
 * "After"). The word right before the number has to sound like the heading word (garbledHeadingWord), so "At 3. She
 * ran" is no "Chapter 3"; a number first in the clip needs no word before it. Not a number running on into a sentence
 * ("After 30 minutes").
 *
 * @param {string} after
 * @param {string} n - the number, as digits
 * @param {string} headingWord - "chapter" or "part"
 * @returns {boolean}
 */
function numberAtClause(after, n, headingWord) {
  const arr = headingWords(after)
  for (let k = 0; k <= DROPPED_HEADING_LEAD && k < arr.length; k++) {
    const t = tokens(arr[k].w)[0]
    if (!/^\d+$/.test(t || '')) continue
    return t === n && arr[k].stop && (k === 0 || garbledHeadingWord(arr[k - 1].w, headingWord))
  }
  return false
}

/**
 * Whether every number of the title after its first `from` words is heard after transcript position `at`, in order:
 * the key of a title is its first two words, and "Dec. 25, 2012" is another letter than "December 25, 2013".
 *
 * @param {string[]} hay - transcript tokens the key was found in
 * @param {number} at - where the key was found (-1: not found)
 * @param {string[]} titleTok - all title tokens
 * @param {number} from - title tokens the key covers
 * @returns {boolean}
 */
function titleNumbersHeard(hay, at, titleTok, from) {
  if (at < 0) return false
  let i = at + 1
  const numbers = []
  titleTok.forEach((t, k) => {
    if (k >= from && /^\d+(?:th)?$/.test(t)) numbers.push(k)
  })
  for (let j = 0; j < numbers.length;) {
    let m = null
    while (i < hay.length && !(m = numberHeardAt(hay, i, titleTok, numbers, j))) i++
    if (!m) return false
    i += m.heard
    j += m.title
  }
  return true
}

/** A part name read between a part heading and the chapter heading has at most this many words ("Part 3. Heart Sick.") */
const PART_NAME_MAX_WORDS = 6

/**
 * A part heading the after-clip opens with ("Part 2." / "Part Three"), with where its words end: the book's part and
 * its first chapter share one start, and the narrator reads both ("Part 2. 46. Wendy."). Null when the clip does not
 * open with "Part" and a number.
 *
 * @param {{w: string, stop: boolean, cap: boolean}[]} arr - from headingWords
 * @returns {{part: string, end: number}|null}
 */
function leadingPartHeading(arr) {
  if (!arr.length || arr[0].w !== 'part' || arr[0].stop) return null
  const span = spokenNumberSpan(arr, 1)
  return span ? { part: `Part ${span.n}`, end: span.end } : null
}

/**
 * The chapter heading read after a part heading that opens the clip (leadingPartHeading): "Part 1. 1. Millie." for
 * "Chapter 1", "Part 2. Hazel. 24. I was warned" for "Chapter 24", "Part 3 Heart Sick 16 Inege" for "16. Inej". The
 * rest of the clip after the part heading is assessed as a clip of its own (assessSpeech), so every way a chapter
 * heading is heard counts there. A part name read in between (up to PART_NAME_MAX_WORDS words, no number in it) is
 * skipped only when the chapter's own number follows it at a clause of its own or before a new capitalised word
 * (a name or the first sentence): "Part 3. Three days later" is no "Chapter 3" behind a part name.
 *
 * @param {string} title
 * @param {string} before
 * @param {{w: string, stop: boolean, cap: boolean, raw: string, sep: string}[]} arr - headingWords of the after-clip
 * @param {number} from - first word after the part heading
 * @returns {{heard: string|null}|null} the chapter heading heard after it (heardHeading of the rest), null when the
 *   chapter's heading does not follow the part heading
 */
function headingAfterPart(title, before, arr, from) {
  const titleTok = titleTokens(title)
  const listNumber = String(title || '').match(/^\s*0*(\d+)(?:\.\s*|:\s+)\S/)
  const number = listNumber ? listNumber[1] : NUMBERED_HEADING_RE.test(titleTok[0] || '') && /^\d+$/.test(titleTok[1] || '') ? titleTok[1] : null
  for (let p = from; p < arr.length && p <= from + PART_NAME_MAX_WORDS; p++) {
    // a number or a heading word in the words skipped is another heading, not a part name ("Li" is a name, "IV" a
    // numeral; "Part 2. Chapter 9 Live" is "Chapter 9" read out, never "9" behind a part name "Chapter")
    const skipped = arr[p - 1]
    if (p > from && (/\d/.test(skipped.w) || isNumberWord(skipped.w) || HEADING_WORD_RE.test(skipped.w) || (skipped.w.length > 1 && ROMAN_RE.test(skipped.w) && skipped.raw === skipped.raw.toUpperCase()))) return null
    const rest = arr.slice(p)
    if (p > from) {
      const first = tokens(rest[0].w)[0]
      const ownNumber = !!number && first === number && (rest[0].stop || !!rest[1]?.cap)
      if (!ownNumber && first !== 'chapter') continue
    }
    const text = rest.map((x) => x.raw + x.sep).join('')
    const v = assess(title, before, text, { withPart: false }).verdict
    if (v.heading && !v.early) return { heard: v.heard }
  }
  return null
}

/** The number words of 1 to 99 run together ("ten", "twentytwo"), for a number Whisper writes onto the word before it */
const SPELLED_NUMBERS = (() => {
  const out = new Map()
  const entries = Object.entries(NUMBER_WORDS)
  for (const [w, n] of entries) out.set(String(n), w)
  for (const [tens, t] of entries) if (t >= 20) for (const [unit, u] of entries) if (u < 10) out.set(String(t + u), tens + unit)
  return out
})()

/**
 * How the title number titleTok[numbers[j]] is heard at hay[i] (titleNumbersHeard), every digit exact:
 * - as itself
 * - run together with the title numbers right after it ("Sol 1196" for "Sol 119 (6)", "sole 4982" for "Sol 498 (2)")
 * - as numbers read one after the other that write it ("soul one nineteen, five" for "Sol 119 (5)": "1", "19"), each
 *   one after the first of two digits or more, so "Chapter 2. 3 days later" does not write a 23
 * - as its number word run onto the title word before it ("Log entry, Solten" for "Sol 10")
 *
 * @param {string[]} hay
 * @param {number} i
 * @param {string[]} titleTok
 * @param {number[]} numbers - indexes of the title numbers still to hear
 * @param {number} j - the one to hear now
 * @returns {{heard: number, title: number}|null}
 */
function numberHeardAt(hay, i, titleTok, numbers, j) {
  const t = titleTok[numbers[j]]
  const h = hay[i]
  if (h === t) return { heard: 1, title: 1 }
  const digits = (x) => /^\d+$/.test(x || '')
  if (!digits(t)) return null
  if (digits(h)) {
    // title numbers written as one: the following title tokens have to be numbers too
    let joined = t
    for (let m = 1; j + m < numbers.length && numbers[j + m] === numbers[j] + m && digits(titleTok[numbers[j + m]]); m++) {
      joined += titleTok[numbers[j + m]]
      if (joined === h) return { heard: 1, title: m + 1 }
      if (joined.length >= h.length) break
    }
    // heard numbers that write the title number
    let written = h
    for (let m = 1; digits(hay[i + m]) && hay[i + m].length >= 2 && written.length < t.length; m++) {
      written += hay[i + m]
      if (written === t) return { heard: m + 1, title: 1 }
    }
    return null
  }
  const spelled = SPELLED_NUMBERS.get(t)
  const wordBefore = titleTok[numbers[j] - 1]
  if (spelled && wordBefore && /^[a-z]+$/.test(h) && h.endsWith(spelled)) {
    const stem = h.slice(0, -spelled.length)
    if (stem.length >= JOIN_PART_MIN && /^[a-z]+$/.test(wordBefore) && tokenMatch(stem, wordBefore)) return { heard: 1, title: 1 }
  }
  return null
}

/**
 * Where a numbered heading is read without its number (assessSpeech): the heading word ("interlude"), the next word not
 * a number, and the rest of the title right after it, e.g. "Interlude 1 - The Dreamer" read as "Interlude, the
 * dreamer". The rest has to be words (no numbers) with one of four letters or more; another number read after the
 * heading word ("Interlude 2, the dreamer") is another heading. -1 when it is not heard.
 *
 * @param {string[]} hay - transcript tokens, stop words dropped
 * @param {string[]} titleTok - all title tokens, stop words dropped
 * @returns {number}
 */
function unnumberedHeadingAt(hay, titleTok) {
  const rest = titleTok.slice(2)
  if (!HEADING_WORD_RE.test(titleTok[0] || '') || !/^\d+$/.test(titleTok[1] || '') || !rest.length) return -1
  if (!rest.every((t) => /^[a-z]+$/.test(t)) || !rest.some((t) => t.length >= 4)) return -1
  for (let p = 0; p <= HEARD_MAX_LEAD_WORDS && p < hay.length; p++) {
    if (hay[p] !== titleTok[0] || /^\d/.test(hay[p + 1] || '')) continue
    if (findTokens(hay.slice(p + 1, p + 1 + rest.length * JOIN_MAX), rest) === 0) return p
  }
  return -1
}

/** A title read only in part (titlePrefixHeard) needs this many of its words heard, and this many left unheard */
const PREFIX_MIN_HEARD = 3
const PREFIX_MIN_LEFT = 2

/**
 * Whether the whole clip is the first words of a long title, in order (wordMatches each), with nothing else said: a
 * podcast-style heading that the clip ends in the middle of ("Criminal Confessions. Season 7." for "Criminal
 * Confessions, Season 7: The Carnival Killer: Episode 1", the rest read after a jingle). At least PREFIX_MIN_HEARD title
 * words heard and PREFIX_MIN_LEFT left, among them a word of four letters or more that is not a month name, so a letter
 * heading cut short before its date ("December 25" for "December 25, 2012") is not heard.
 *
 * @param {string[]} hay - all transcript tokens of the clip, stop words dropped
 * @param {string[]} titleTok - all title tokens, stop words dropped
 * @returns {boolean}
 */
function titlePrefixHeard(hay, titleTok) {
  if (hay.length < 2 || titleTok.length < PREFIX_MIN_HEARD + PREFIX_MIN_LEFT) return false
  let i = 0
  let k = 0
  while (i < hay.length) {
    const m = wordMatches(hay, i, titleTok, k)[0]
    if (!m) return false
    i += m.heard
    k += m.title
  }
  const left = titleTok.slice(k)
  return k >= PREFIX_MIN_HEARD && left.length >= PREFIX_MIN_LEFT && left.some((t) => /^[a-z]{4,}$/.test(t) && !MONTH_NAMES.has(t))
}

/** How letters are said, for a name Whisper writes as the letters it sounds like ("ME" for "Emmie") */
const LETTER_NAMES = Object.freeze({ a: 'ay', b: 'bee', c: 'see', d: 'dee', e: 'ee', f: 'ef', g: 'gee', h: 'aitch', j: 'jay', k: 'kay', l: 'el', m: 'em', n: 'en', o: 'oh', p: 'pee', q: 'cue', r: 'ar', s: 'es', t: 'tee', u: 'you', v: 'vee', x: 'ex', z: 'zee' })

/**
 * Where a one word title of four letters or more is heard as two capital letters that say it (assessSpeech): "ME" or
 * "M.E." for "Emmie" (em-ee), "LV" for "Elvie". The letters said have to give the same spellingKey as the title word, so "TV",
 * "OK" or "US" are no name. Only upper case pairs in the transcript count (an initialism, not the word "me"). -1 when
 * it is not heard.
 *
 * @param {string} after - the after clip as transcribed (case kept)
 * @param {string} want - the title token
 * @returns {number} the word position
 */
function spelledAsLettersAt(after, want) {
  if (!/^[a-z]{4,}$/.test(want)) return -1
  const key = lettersSoundKey(want)
  const found = String(after || '').match(/[A-Za-z0-9]+/g) || []
  for (let p = 0; p <= HEARD_MAX_LEAD_WORDS && p < found.length; p++) {
    // "ME", or the letters one by one: "M.E.", "M .E."
    const w = /^[A-Z]{2}$/.test(found[p]) ? found[p] : /^[A-Z]$/.test(found[p]) && /^[A-Z]$/.test(found[p + 1] || '') ? found[p] + found[p + 1] : null
    if (!w) continue
    const letters = [...w.toLowerCase()]
    if (!letters.every((c) => c in LETTER_NAMES)) continue
    if (lettersSoundKey(letters.map((c) => LETTER_NAMES[c]).join('')) === key) return p
  }
  return -1
}

/**
 * A transcript with the digits Whisper writes onto the word before them split off ("Log entry, soul22." for "Sol 22",
 * "Soul67"). Only for the speech: a file or title name such as "Red Rising-Part01" keeps its own tokens.
 *
 * @param {string} text
 * @returns {string}
 */
function unglueNumbers(text) {
  return String(text || '').replace(/([A-Za-z])(?=\d)/g, '$1 ')
}

/**
 * assessSpeech, and whether the heading opens the after-clip (headingOpensClip)
 *
 * A start in the list's closing run (opts.atEnd, see atListEnd) is back matter when the book's closing words open its
 * clip ("The end.", the credits: bookClosingAtStart), whatever its title, or, for a title that is no chapter heading
 * or number, when the story's "The end." closes the clip before it ("Ending Skit" after "The end.").
 *
 * @param {string} title
 * @param {string} before - transcript of the clip before the start
 * @param {string} after - transcript of the clip after the start
 * @param {{atEnd?: boolean, prevTitle?: string|null}} [opts] - prevTitle: the previous chapter's title (headingOpensClip)
 * @returns {{verdict: {before: string, after: string, heading: boolean, late: boolean, early: boolean, heard: string|null, expected: boolean}, opens: boolean}}
 */
function assess(title, before, after, { atEnd = false, prevTitle = null, withPart = true } = {}) {
  before = String(before || '')
  after = String(after || '')
  const bw = words(before)
  const aw = words(after)
  const tail = bw.slice(-8).join(' ')
  const head3 = aw.slice(0, 3).join(' ')

  // heading words of this chapter, e.g. "chapter 12", "interlude quasar", "prologue" (a list index like "3. " is not read out)
  const allTitleTok = titleTokens(title)
  const tt = allTitleTok.slice(0, 2)
  // a named heading word one letter off ("Prolong." for "Prologue.") is listened for as that heading word, unless the
  // title itself has that word ("Prolong the Night")
  const allowGarbled = !rawWords(title).some((x) => garbledNamedHeading(x.w))
  const garbledHeadings = { garbledHeadings: allowGarbled }
  const tailTok = tokens(unglueNumbers(tail), garbledHeadings)
  const headTok = tokens(unglueNumbers(head3), garbledHeadings)
  const afterTok = tokens(unglueNumbers(aw.slice(0, 25).join(' ')), garbledHeadings)

  // the transcript words before the heading (a short lead-in like "Heat 2 of 7." is part of the heading)
  // the heading word itself ("chapter", "part") is matched exactly; only the words after it are spelling tolerant
  const isHeadingTitle = tt.length > 0 && HEADING_WORD_RE.test(tt[0])
  const at = findTokens(afterTok, tt, isHeadingTitle)
  const startsWithHeading = tt.length > 0 && headTok.length > 0 && headTok[0].startsWith(tt[0])

  const late = isHeadingTitle && findTokens(tailTok, tt, true) >= 0 && !startsWithHeading
  const early = isHeadingTitle && !startsWithHeading && at >= 0 && at > 5

  // heading (not in the script): the title's words, with the same stop words dropped from the transcript as from
  // the title, so "The Ashes of Rome" (key "ashes rome") matches a spoken "The Ashes of Rome"
  const hay = afterTok.filter((t) => !TITLE_STOP.has(t))
  // every number of the title has to be heard too, not only those of the key ("Dec. 25, 2012" is not "December 25, 2013")
  const keyFound = findTokens(hay, tt, isHeadingTitle)
  const keyAt = titleNumbersHeard(hay, keyFound, allTitleTok, tt.length) ? keyFound : -1
  // a stop word heard for a number ("a year ago" for "1 Year Ago"), so with the transcript's stop words kept too
  const keyAllFound = isHeadingTitle ? -1 : findTokens(afterTok, tt)
  const keyAtAll = titleNumbersHeard(
    afterTok,
    keyAllFound,
    allTitleTok.filter((t) => !TITLE_STOP.has(t)),
    tt.length
  )
    ? keyAllFound
    : -1
  // a longer named title heard with a word changed or garbled (titleMostlyHeard)
  const mostlyAt = isHeadingTitle ? -1 : titleMostlyHeard(hay, allTitleTok, HEARD_MAX_LEAD_WORDS)
  // the heading word left out or garbled before the number: "Part Two: Jet" read as "2. Jet", "Chapter 14: Present Day"
  // heard as "After 14. Present day", "Epilogue: Chapter 73: Allison" read as "Epilogue 73. Allison"; the number has to
  // be followed by the next title word, within the first DROPPED_HEADING_LEAD words
  const dropped = allTitleTok.filter((t, k) => !(NUMBERED_HEADING_RE.test(t) && /^\d+$/.test(allTitleTok[k + 1] || '')))
  const droppedFound = dropped.length >= 2 && dropped.length < allTitleTok.length ? findTokens(hay, dropped.slice(0, 2), HEADING_WORD_RE.test(dropped[0])) : -1
  const droppedAt = titleNumbersHeard(hay, droppedFound, dropped, 2) ? droppedFound : -1
  // many narrators read "Chapter 2: Allison" as "2. Allison": the chapter's number alone, as the first word, counts too
  // so does the list number of "5. Kaz" read as "5. Caz" (Whisper spells the name differently)
  // ...or a list number with a colon ("10: Lora" read as "10. Laura.")
  const listNumber = String(title || '').match(/^\s*0*(\d+)(?:\.\s*|:\s+)\S/)
  const headingNumber = NUMBERED_HEADING_RE.test(tt[0] || '') && /^\d+$/.test(tt[1] || '') ? tt[1] : null
  const numberFirst = (!!headingNumber && (afterTok[0] === headingNumber || numberAtClause(after, headingNumber, tt[0]))) || (!!listNumber && afterTok[0] === listNumber[1])
  // ...and another number read out first is another chapter, whatever the name after it ("3. Clare" is not "2. Claire")
  const otherNumberFirst = !!listNumber && /^\d+$/.test(afterTok[0] || '') && afterTok[0] !== listNumber[1] && !!heardHeading(after)
  const atStart = (k) => k >= 0 && k <= HEARD_MAX_LEAD_WORDS
  // the index number of a numbered heading left out: "Interlude 1 - The Dreamer" read as "Interlude, the dreamer"
  const unnumberedAt = isHeadingTitle ? unnumberedHeadingAt(hay, allTitleTok) : -1
  // a long title read as far as the clip's speech goes: "Criminal Confessions, Season 7: The Carnival Killer: Episode 1"
  // with only "Criminal Confessions. Season 7." in the clip
  const prefixHeard = aw.length <= 25 && titlePrefixHeard(hay, allTitleTok)
  // a one word title heard as its letters: "Emmie" transcribed "ME" (em-ee)
  const lettersAt = allTitleTok.length === 1 ? spelledAsLettersAt(after, allTitleTok[0]) : -1
  let heading = (atStart(keyAt) || atStart(keyAtAll) || atStart(mostlyAt) || atStart(unnumberedAt) || atStart(lettersAt) || prefixHeard || (droppedAt >= 0 && droppedAt <= DROPPED_HEADING_LEAD) || numberFirst || compositeHeard(title, afterTok)) && !early && !otherNumberFirst

  // a start flagged LATE or EARLY is not where the speech check listened for, so what it heard there may be the
  // neighbouring chapter ("End of chapter three. ... Chapter four.")
  // a section that sounds like the credits or a publisher's closing words is back matter whatever its title, unless the
  // title is a chapter heading ("This has been a Hachette Audio production", "visit joinraisingreaders.com")
  const headingOrNumber = isHeadingTitle || /^\s*\d/.test(String(title || ''))
  // in the list's closing run, the book's closing words at the start (or, for a section without a chapter heading or
  // number, the story's "The end." right before it) make it back matter: "Chapter 65" on "We hope you have enjoyed this
  // audio production", "Chapter 48" / "68 Closing" on "The end.", "Ending Skit" after "The end."
  const closing = atEnd && (bookClosingAtStart(after) || (!isHeadingTitle && storyEndedBefore(before)))
  const expected = isHeadingExpected(title) && !(CREDITS_SPEECH_RE.test(`${after} `) && !headingOrNumber) && !closing
  // a number alone at a front or back matter start is more likely "To my..." heard as "2." than a chapter number
  let heard = late || early ? null : heardHeading(after, { bare: expected, garbled: allowGarbled })

  // a part heading the start opens with, when the chapter is not the part itself: the part and its first chapter share
  // this start ("Part 1. 1. Millie." at "Chapter 1"); the chapter's heading may follow it, and what is heard is then the
  // chapter's heading (chapterPlan.findPartStarts reads the part heading from the clip)
  const lead = withPart && !late && !early && !(isHeadingTitle && tt[0] === 'part') ? leadingPartHeading(headingWords(after)) : null
  const behind = lead ? headingAfterPart(title, before, headingWords(after), lead.end) : null
  if (behind) {
    heading = true
    heard = behind.heard || heard
  }
  // front or back matter whose closing credits begin right at the start (creditsAtStart): what a heard heading is for
  // a chapter. Only set when true, so clients and stored verdicts that predate it read the same.
  const credits = !expected && !late && !early && !heard && creditsAtStart(before, after)

  // the heading opens the after-clip (headingOpensClip): found first, with nothing before it but numbers (a list index
  // "21.", the dates of "1961. Years of secrecy"), or the chapter's number read first as a clause of its own ("28. In
  // some ways", "After 14. Present day")...
  const numbersOnly = (arr, k) => k >= 0 && k <= HEARD_MAX_LEAD_WORDS && arr.slice(0, k).every((t) => /^\d+$/.test(t))
  const hw = headingWords(after)
  const aloneFirst = (n) => hw.length > 0 && tokens(hw[0].w)[0] === n && hw[0].stop
  const numberOpens = (!!headingNumber && (aloneFirst(headingNumber) || (hw.length > 1 && garbledHeadingWord(hw[0].w, tt[0]) && tokens(hw[1].w)[0] === headingNumber && hw[1].stop))) || (!!listNumber && aloneFirst(listNumber[1]))
  // a title that is only a number ("Two", "003") opens the clip only as that number said alone ("Two. I never went
  // back"), not as a number in a sentence ("three children and not two")
  const bareNumberTitle = allTitleTok.length === 1 && /^\d+$/.test(allTitleTok[0])
  const firstHeard = bareNumberTitle ? aloneFirst(allTitleTok[0]) : numbersOnly(hay, keyAt) || numbersOnly(afterTok, keyAtAll) || numbersOnly(hay, mostlyAt) || (droppedAt >= 0 && droppedAt <= DROPPED_HEADING_LEAD && numbersOnly(hay, droppedAt)) || numberOpens
  // ...right after a break: the before-clip ends a sentence ("...pool of his own blood."), or ends with the previous
  // chapter's own heading ("Part 3" for "Part Three", "Part 4. The Trick to Falling"), which Whisper often leaves without
  // a full stop. A start after a word that runs on ("the door to | Pollard's Tavern", "The | Ring of Fire", "1947 to |
  // 1949", "William Shakespeare, Henry | 6. Ballard's Mill", "Chapter 2. The | Bridge, 1865") splits a sentence, a title
  // or a number, whatever is heard after it
  const bh = headingWords(before)
  const clauseStarts = bh.map((x, k) => (k === 0 || bh[k - 1].stop ? k : -1)).filter((k) => k >= 0)
  const endsWithPrevHeading =
    !!prevTitle &&
    clauseStarts.slice(-2).some(
      (k) =>
        assess(
          prevTitle,
          '',
          bh
            .slice(k)
            .map((x) => x.w)
            .join(' ')
        ).verdict.heading
    )
  // a part or chapter heading read just before the start that is not the previous chapter's: the heading block runs
  // across the start ("Who the hell did I kill last night? Part 2. | 46. Wendy." in a list without part chapters)
  const endsWithSpokenHeading = clauseStarts.slice(-2).some((k) => /^(chapter|part|book|volume)$/.test(bh[k].w) && /^\d+$/.test(tokens(bh[k + 1]?.w || '')[0] || ''))
  const cleanBreak = !bh.length || endsWithPrevHeading || (/[.!?…:;]["'”’)\]]*\s*$/.test(before) && !endsWithSpokenHeading)
  // ...and the before-clip does not end inside the heading: with the heading word, the list index or another word of the
  // title ("...we had to be content Chapter | 6 I had known", "...knowing the difference. 6. | Nina" for "6. Nina",
  // "Chapter 2. | The Bridge, 1865" for "2. The Bridge, 1865", "Twelve. | Twelve. What someone" for "Chapter 12")
  const lastBefore = tokens(bw.slice(-2).join(' ')).slice(-1)[0]
  const splitsHeading = !!lastBefore && (HEADING_WORD_RE.test(lastBefore) || (!!listNumber && lastBefore === listNumber[1]) || allTitleTok.some((t) => tokenMatch(lastBefore, t) || NUMBER_HOMOPHONES[t] === lastBefore))
  // ...and the after-clip is not Whisper counting on a silence or noise ("1. 2. 4. Reaper. 4. 3. 4. 4. 5.")
  const countingLoop = afterTok.slice(0, 9).filter((t) => /^\d+$/.test(t)).length >= 6
  // ...nor with the heading itself (the start is after it: "Iona. 1817. Waterloo to Hampton Court. | Iona was floored",
  // "My husband's wife. | My husband's wife is"); for heading titles that is LATE
  const tailHay = tailTok.filter((t) => !TITLE_STOP.has(t))
  const headingBefore = tt.length > 0 && findTokens(tailHay, tt, isHeadingTitle) >= 0
  const opens = heading && !late && !early && firstHeard && cleanBreak && !splitsHeading && !headingBefore && !countingLoop

  return { verdict: { before: before.slice(0, MAX_TEXT), after: after.slice(0, MAX_TEXT), heading, late, early, heard, expected, ...(credits ? { credits: true } : {}) }, opens }
}

/**
 * The verify-report rules for one chapter start.
 *
 * @param {string} title
 * @param {string} before - transcript of the clip before the start
 * @param {string} after - transcript of the clip after the start
 * @param {{atEnd?: boolean}} [opts] - see assess
 * @returns {{before: string, after: string, heading: boolean, late: boolean, early: boolean, heard: string|null, expected: boolean}}
 */
function assessSpeech(title, before, after, { atEnd = false } = {}) {
  return assess(String(title ?? ''), before, after, { atEnd }).verdict
}

/**
 * Whether the chapter's own heading opens the after-clip right after a break, so the start is right before it:
 * - the heading is heard (not LATE or EARLY) as the first words of the clip, or after numbers only (a list index such as
 *   "21." for "21. Inej", the date read before a named heading: "1961. Years of secrecy"), or as the chapter's number
 *   said alone first ("28. In some ways" for "Chapter 28"); a title that is only a number only as that number alone
 * - the before-clip ends a sentence, or with the previous chapter's heading (`prevTitle`: "Can I give you a key ages
 *   ago? Part 3" before "Chapter 28" after "Part Three"), and not with the heading word ("...content Chapter | 6")
 * Other words before the heading ("Mark Watney. Diary of an AssCan" after "...selections from the files of"), or a start
 * after a word that runs on ("the door to | Pollard's Tavern", "The | Ring of Fire"), split a sentence, a lead-in or the
 * title: not opened.
 *
 * @param {string} title
 * @param {string} before
 * @param {string} after
 * @param {string|null} [prevTitle] - the previous chapter's title
 * @returns {boolean}
 */
function headingOpensClip(title, before, after, prevTitle = null) {
  return assess(title, before, after, { prevTitle }).opens
}

/**
 * File labels. Chapters taken from the file names, or from the chapter marks a ripper wrote, are often named after the
 * file and not after the heading the narrator reads: "The Housemaid - 03", "Normal People - 002", "The Night Circus 3",
 * "02. This Thing Between Us A Novel", "Chapter 005 - 00:32:16" (a counter and the section's length), "003", or a
 * track index in front of the real title ("4 Chapter 2", "02 None of This Is True - Part One - Saturday, 13th July").
 * The counter in them counts files, not chapters: "The Housemaid - 04" is where the narrator says "Chapter 2". Matched
 * as headings, every start of such a book was flagged ("heading not heard", "other heading heard"), and the heading
 * search took the book's title in the opening credits for the heading of "The Night She Disappeared - 02".
 *
 * A list is labelled when the first number of at least LABEL_SHARE of its titles runs with the list position (from 0 or
 * 1: the counter) and one of these says the counter is not a chapter number:
 * - the rest of the titles starts with the same words, and they are the book's title (or label words such as "Track")
 * - the titles end in a time stamp (LABEL_TIME_RE), the length rippers write after the counter
 * - the titles are only the counter, zero-padded ("001", "02")
 * - the counter comes first and at least half the titles carry a heading of their own after it ("2 Prologue",
 *   "4 Chapter 2")
 * What is left of a title after the counter, the book's title and the time stamp is the heading the narrator reads
 * ("Part One - Saturday, 13th July"). A title with nothing left is a pure label: it names no heading at all.
 *
 * @param {(string|undefined)[]} titles - by chapter index (may be sparse: a speech check of some chapters)
 * @param {{bookTitle?: string}} [opts]
 * @returns {{kind: 'named'|'timed'|'numbered'|'indexed', heads: (string|null)[]}|null} heads by chapter index: the title
 *   to listen for (the title itself when it does not follow the counter), null for a pure label; null when the list
 *   is not labelled
 */
function fileLabels(titles, { bookTitle = '' } = {}) {
  const entries = []
  if (Array.isArray(titles)) titles.forEach((t, i) => typeof t === 'string' && t.trim() && entries.push({ i, raw: t }))
  if (entries.length < LABEL_MIN_TITLES) return null
  const need = Math.ceil(LABEL_SHARE * entries.length)
  const timed = entries.filter((e) => LABEL_TIME_RE.test(e.raw)).length >= need
  for (const e of entries) {
    e.base = timed ? e.raw.replace(LABEL_TIME_RE, '') : e.raw
    const m = /\d+/.exec(e.base)
    e.num = m ? { v: Number(m[0]), at: m.index, text: m[0] } : null
  }
  let from = null
  for (const k of [1, 0]) {
    if (entries.filter((e) => e.num && e.num.v === e.i + k).length >= need) {
      from = k
      break
    }
  }
  if (from === null) return null
  const counted = entries.filter((e) => e.num && e.num.v === e.i + from)
  for (const e of counted) {
    e.left = e.base.slice(0, e.num.at).replace(LABEL_SEP_END_RE, '')
    e.right = e.base.slice(e.num.at + e.num.text.length).replace(LABEL_SEP_START_RE, '')
    e.rest = `${e.left} ${e.right}`.trim()
    e.words = labelWords(e.rest)
  }
  // the words every title starts with
  const prefix = []
  for (;;) {
    const k = prefix.length
    const counts = new Map()
    for (const e of counted) if (e.words.length > k && prefix.every((w, j) => e.words[j] === w)) counts.set(e.words[k], (counts.get(e.words[k]) || 0) + 1)
    const best = [...counts.entries()].sort((a, b) => b[1] - a[1])[0]
    if (!best || best[1] < need) break
    prefix.push(best[0])
  }
  const book = labelWords(bookTitle)
  const startsWith = (a, b) => b.length > 0 && b.length <= a.length && b.every((w, j) => a[j] === w)
  const bookPrefix = prefix.length > 0 && book.length > 0 && prefix.some((w) => w.length >= 3) && (startsWith(book, prefix) || startsWith(prefix, book))
  const labelPrefix = prefix.length > 0 && prefix.every((w) => LABEL_WORDS.has(w))
  let kind = null
  let strip = 0
  if (bookPrefix || labelPrefix) {
    kind = 'named'
    // the book's title (when the titles' common words run on past it, only that part: "<Book> - Part One - ...")
    strip = labelPrefix ? prefix.length : Math.min(prefix.length, book.length)
  } else if (timed) kind = 'timed'
  else if (counted.every((e) => !e.rest) && counted.some((e) => e.num.text.length > 1 && e.num.text[0] === '0')) kind = 'numbered'
  else if (counted.every((e) => !e.left) && counted.filter((e) => e.rest && (heardHeading(e.rest) || !isHeadingExpected(e.rest))).length * 2 >= counted.length) kind = 'indexed'
  if (!kind) return null

  const heads = []
  for (const e of entries) heads[e.i] = e.raw
  for (const e of counted) e.head = strip ? cutWords(e.rest, strip) : e.rest
  // what is left is the same in every title ("01 The Silent Companions - Laura Purcell", "Leviathan Wakes 01/18",
  // "01 Vicious (Unabridged)"): more of the label, a heading differs from chapter to chapter
  const sameHead = new Map()
  for (const e of counted) {
    const k = labelWords(e.head).join(' ')
    sameHead.set(k, (sameHead.get(k) || 0) + 1)
  }
  for (const e of counted) {
    const w = labelWords(e.head)
    let head = e.head
    // "1 The Boyfriend": the book's title alone is the opening credits' label
    if (book.length && w.join(' ') === book.join(' ')) head = ''
    // "Chapter 005 - 00:32:16", "Demon Copperhead - Part 12": only the counter's own word is left, without its number
    else if (w.every((x) => LABEL_WORDS.has(x) || LABEL_COUNTER_WORDS.has(x))) head = ''
    else if (sameHead.get(w.join(' ')) >= need) head = ''
    heads[e.i] = head || null
  }
  return { kind, heads }
}

/** A time stamp or length after a title: "Chapter 005 - 00:32:16", "Track 3 (12:04)" */
const LABEL_TIME_RE = /\s*(?:[-–—|,]\s*)?[([]?\d{1,3}:\d{2}(?::\d{2})?(?:[.,]\d+)?[)\]]?\s*$/
/** Separators around the counter of a file label */
const LABEL_SEP_END_RE = /[\s\-–—_.:#,([]+$/
const LABEL_SEP_START_RE = /^[\s\-–—_.:,)\]]+/
/** Words of a file label that are never read out as a heading */
const LABEL_WORDS = new Set(['track', 'disc', 'disk', 'cd', 'file'])
/** Heading words that need a number: left without one, they name no heading */
const LABEL_COUNTER_WORDS = new Set(['chapter', 'part'])
const LABEL_MIN_TITLES = 3
const LABEL_SHARE = 0.9

/** Lower case words of a label (apostrophes dropped, anything else non-alphanumeric splits) */
function labelWords(s) {
  return String(s || '')
    .toLowerCase()
    .replace(/[’']/g, '')
    .split(/[^a-z0-9]+/)
    .filter(Boolean)
}

/** The text after the first n words (labelWords) of s, without the separators in front */
function cutWords(s, n) {
  const re = /[A-Za-z0-9’']+/g
  let m
  let k = 0
  let end = 0
  while (k < n && (m = re.exec(s))) {
    // a word of apostrophes only is no word (labelWords drops it)
    if (!/[A-Za-z0-9]/.test(m[0])) continue
    k++
    end = m.index + m[0].length
  }
  return s.slice(end).replace(LABEL_SEP_START_RE, '').trim()
}

/**
 * The speech check of a pure file label (fileLabels): the label names no heading, so any heading heard right at the
 * start confirms it (heading: true, with `heard` the heading to take as the title), and a section that sounds like the
 * credits is back matter (expected: false), and so is one in the list's closing run (opts.atEnd, see atListEnd) that
 * opens with the book's closing words (bookClosingAtStart). `label: true` marks the verdict.
 *
 * @param {string} before
 * @param {string} after
 * @param {{atEnd?: boolean}} [opts]
 * @returns {{before: string, after: string, heading: boolean, late: boolean, early: boolean, heard: string|null, expected: boolean, label: true}}
 */
function assessLabelSpeech(before, after, { atEnd = false } = {}) {
  before = String(before || '')
  after = String(after || '')
  const credits = CREDITS_SPEECH_RE.test(`${after} `) || (atEnd && bookClosingAtStart(after))
  const heard = credits ? null : heardHeading(after)
  return { before: before.slice(0, MAX_TEXT), after: after.slice(0, MAX_TEXT), heading: !!heard, late: false, early: false, heard, expected: !credits, label: true }
}

/**
 * The speech check of the chapters of a list, by chapter index: titles that are file labels (fileLabels) are checked
 * for the heading left in them, or as a pure label (assessLabelSpeech); a verdict checked for a heading other than the
 * title carries it as `listenedFor`. Other lists are checked title by title (assessSpeech).
 *
 * @param {(string|undefined)[]} titles - by chapter index
 * @param {{bookTitle?: string}} [opts]
 * @returns {{head: (index: number) => string|null, assess: (index: number, before: string, after: string, opts?: {atEnd?: boolean}) => Object}}
 *   head: the title listened for, null for a pure label
 */
function speechAssessor(titles, { bookTitle = '' } = {}) {
  const labels = fileLabels(titles, { bookTitle })
  const head = (index) => {
    const h = labels ? labels.heads[index] : undefined
    return h === undefined ? (titles?.[index] ?? '') : h
  }
  return {
    head,
    assess(index, before, after, opts = {}) {
      if (!labels) return assessSpeech(titles?.[index], before, after, opts)
      const h = head(index)
      if (h === null) return assessLabelSpeech(before, after, opts)
      const verdict = assessSpeech(h, before, after, opts)
      return h === titles[index] ? verdict : { ...verdict, listenedFor: h }
    }
  }
}

/** Words of the before clip that anchor a context clip (textAfterAnchor) */
const ANCHOR_WORDS = 3

/**
 * The part of a context clip that comes after the speech the start's before clip ended with. A clip that starts in
 * the previous sentence keeps Whisper from dropping a short heading after the pause ("...sex at all. 36. After lunch"
 * where a clip from inside the pause only gives "After lunch"); the text after the last ANCHOR_WORDS words of `before`
 * is what follows the start (the last of them exact, and one of the two before it).
 *
 * @param {string} context - transcript of a clip that starts before the pause
 * @param {string} before - transcript of the clip before the start
 * @returns {string|null} null when the anchor is not found
 */
function textAfterAnchor(context, before) {
  const norm = (w) =>
    w
      .toLowerCase()
      .replace(/[’']/g, '')
      .replace(/[^a-z0-9]+/g, '')
  const anchor = words(before).map(norm).filter(Boolean).slice(-ANCHOR_WORDS)
  if (anchor.length < ANCHOR_WORDS) return null
  const raw = words(context)
  const n = raw.map(norm)
  // the last word has to match and one of the two before it (Whisper hears "let him down" once, "let them down" once)
  for (let j = n.length - 1; j >= 0; j--) {
    if (n[j] !== anchor[ANCHOR_WORDS - 1]) continue
    const prev = []
    for (let p = j - 1; p >= 0 && prev.length < ANCHOR_WORDS - 1; p--) if (n[p]) prev.push(n[p])
    const hits = prev.filter((w, k) => w === anchor[ANCHOR_WORDS - 2 - k]).length
    if (hits >= 1) return raw.slice(j + 1).join(' ')
  }
  return null
}

/** Words of the next start's after clip that have to be found in a short section's after clip (sectionSpeech) */
const SECTION_ANCHOR_WORDS = 3
/**
 * A section shorter than this can have the next start inside its after clip: the plain check listens AFTER_SEC after a
 * start, the heading recheck RECHECK_CLIP_SEC (12 s) from a little before it
 */
const SECTION_CLIP_SEC = 12

/**
 * The speech of a section shorter than its after clip, cut to the section itself. A ten second clip after a four second
 * Dedication ("for you.") runs on into the next chapter, so it hears that chapter's heading ("for you. Chapter 1 You
 * are about to begin..."), and the start looked like one whose heading is wrong ('heard-other-heading'), although the
 * heading belongs to the next start. Where the next start begins inside the clip, hears that same heading itself (not
 * LATE or EARLY), and the words its own after clip opens
 * with (SECTION_ANCHOR_WORDS of them, exact) are found in this clip after at least one word, the part before them is the
 * section's own speech, and the start is assessed again on that. Only adopted when it changes the verdict this
 * way: a heading heard that is not the title's (heading false) is not heard in the section's own speech, with LATE,
 * EARLY and expected as they were. A start whose own heading is missing stays 'heading-not-heard'; nothing else changes.
 *
 * @param {{index: number, start: number, title: string, speech: Object|null}[]} rows - every chapter of the book, by index
 * @returns {Map<number, Object>} index -> the cut speech (with `afterClip`: the whole clip's text, `sectionCut`: words kept)
 */
function sectionSpeech(rows) {
  const out = new Map()
  const norm = (w) =>
    w
      .toLowerCase()
      .replace(/[’']/g, '')
      .replace(/[^a-z0-9]+/g, '')
  const sorted = [...(rows || [])].filter((r) => r && Number.isFinite(r.start)).sort((a, b) => a.start - b.start)
  for (let k = 0; k + 1 < sorted.length; k++) {
    const row = sorted[k]
    const next = sorted[k + 1]
    const s = row.speech
    const ns = next.speech
    // the heading has to be the one the next start hears itself, right at its start
    if (!s || !ns || !s.heard || s.heading === true || s.late || s.early || ns.late || ns.early || ns.heard !== s.heard) continue
    const gap = next.start - row.start
    if (!(gap > 0 && gap < SECTION_CLIP_SEC)) continue
    const anchor = words(ns.after || '')
      .map(norm)
      .filter(Boolean)
      .slice(0, SECTION_ANCHOR_WORDS)
    if (anchor.length < SECTION_ANCHOR_WORDS) continue
    const raw = words(s.after || '')
    const n = raw.map(norm)
    let cut = -1
    for (let j = 1; j < n.length && cut < 0; j++) {
      if (!n[j]) continue
      // the anchor's words in a row, words that normalise to nothing (a lone dash) skipped
      let p = j
      let m = 0
      while (p < n.length && m < anchor.length) {
        if (!n[p]) {
          p++
          continue
        }
        if (n[p] !== anchor[m]) break
        p++
        m++
      }
      if (m === anchor.length) cut = j
    }
    if (cut < 1) continue
    const own = raw.slice(0, cut).join(' ')
    if (!own.trim()) continue
    const again = assessSpeech(row.title, s.before, own)
    if (again.heard === s.heard || again.late !== !!s.late || again.early !== !!s.early || again.expected !== s.expected) continue
    const cutSpeech = { ...s, ...again, afterClip: String(s.after || '').slice(0, MAX_TEXT), sectionCut: cut }
    if (!again.credits) delete cutSpeech.credits
    out.set(row.index, cutSpeech)
  }
  return out
}

/**
 * Snap verifier backed by the chapterbot sidecar (see chapterSnapRunner's verifier seam).
 *
 * @param {Object} params
 * @param {string[]} params.titles - resolved chapter titles, by index
 * @param {string} [params.bookTitle] - the book's title, to recognise file labels ("<Book> - 03", see fileLabels)
 * @param {Set<string>} [params.skipReasons] - proposals with these reasons are not checked
 * @param {Object} [params.client] - chapterbotClient (tests)
 * @param {() => number} [params.now]
 * @param {number} [params.deadlineMs] - budget from now; defaults to the HTTP request budget (VERIFY_DEADLINE_MS)
 * @param {number} [params.maxStarts] - starts checked per verify(); defaults to the HTTP limit (MAX_VERIFY_STARTS).
 *   The auto pipeline checks a book in chunks of this size with a longer deadline, so the sidecar sees the same request
 *   sizes as from the HTTP route.
 * @param {number} [params.batchSize] - starts per sidecar request (BATCH_SIZE); the pipeline sends a whole chunk, so a
 *   sidecar with WORKERS > 1 transcribes more clips at once
 * @param {boolean} [params.listComplete] - titles is the whole list (default), so the list's closing run is known
 *   (atListEnd); false for a batch of some chapters only
 * @returns {{verify: Function}}
 */
function createVerifier({ titles, bookTitle = '', skipReasons = new Set(), client = chapterbotClient, now = Date.now, deadlineMs = VERIFY_DEADLINE_MS, maxStarts = MAX_VERIFY_STARTS, batchSize = BATCH_SIZE, listComplete = true }) {
  // file labels ("The Housemaid - 03") are checked for the heading left in them, see fileLabels
  const assessor = speechAssessor(titles, { bookTitle })
  // the budget covers the snap that runs before verify(), so it starts now
  const deadlineAt = now() + deadlineMs
  return {
    async verify({ proposals, timeline, signal }) {
      const warnings = []
      // the first chapter has no "before"; verify-report skips starts under 1 s
      const wanted = proposals.filter((p) => p.index > 0 && p.proposedStart >= 1 && !skipReasons.has(p.reason))
      if (!wanted.length) return { verdicts: [], warnings }

      let files
      try {
        files = client.mapFiles(timeline)
      } catch (error) {
        Logger.warn(`[ChapterbotSpeech] Not sending audio to chapterbot: ${error.message}`)
        warnings.push('Speech check skipped: the audio files are outside the configured chapterbot path map')
        return { verdicts: [], warnings }
      }
      if (!files.length) {
        warnings.push('Speech check skipped: no audio files')
        return { verdicts: [], warnings }
      }

      const checked = wanted.slice(0, maxStarts)
      if (wanted.length > checked.length) {
        warnings.push(`Speech check limited to ${maxStarts} chapters per request: ${wanted.length - checked.length} not checked. Resend with "indexes" set to the rest to check them.`)
      }

      const verdicts = []
      let notChecked = 0
      let b = 0
      while (b < checked.length) {
        if (signal?.aborted) break
        // size each batch to the time left, so the request ends inside the budget
        const remaining = deadlineAt - now()
        const fit = Math.floor((remaining - EST_MS_PER_REQUEST) / EST_MS_PER_START)
        const size = Math.min(batchSize, checked.length - b, fit)
        if (size < 1) {
          notChecked = checked.length - b
          break
        }
        const batch = checked.slice(b, b + size)
        let results
        try {
          ;({ results } = await client.verify({ files, starts: batch.map((p) => p.proposedStart), beforeSec: BEFORE_SEC, afterSec: AFTER_SEC, signal, timeoutMs: remaining }))
        } catch (error) {
          if (signal?.aborted) break
          Logger.warn(`[ChapterbotSpeech] Speech check failed: ${error.message}`)
          const left = checked.length - b
          if (error.code === 'timeout') notChecked = left
          else warnings.push(error.status === 503 || error.status === 429 ? `Speech check skipped: chapterbot is busy, ${left} chapters not checked, try again later` : `Speech check failed: ${left} chapters not checked`)
          break
        }
        for (const p of batch) {
          // the sidecar echoes each start; match within a millisecond
          const r = results.find((x) => Math.abs(x.start - p.proposedStart) < 0.001)
          if (!r) continue
          const speech = assessor.assess(p.index, r.before, r.after, { atEnd: listComplete && atListEnd(titles, p.index) })
          verdicts.push({ index: p.index, speech, ...(speech.late || speech.early ? { confidence: 'low' } : {}) })
        }
        b += size
      }
      if (notChecked > 0) warnings.push(`Speech check time limit reached: ${notChecked} chapters not checked. Resend with "indexes" set to them to check them.`)
      return { verdicts, warnings }
    }
  }
}

module.exports = {
  AFTER_SEC,
  BATCH_SIZE,
  MAX_VERIFY_STARTS,
  VERIFY_DEADLINE_MS,
  tokens,
  tokenMatch,
  isHeadingExpected,
  bookClosingAtStart,
  storyEndedBefore,
  atListEnd,
  heardHeading,
  garbledNamedHeading,
  closingWordsAtStart,
  creditsAtStart,
  leadingPartHeading,
  headingWords,
  assessSpeech,
  headingOpensClip,
  fileLabels,
  assessLabelSpeech,
  speechAssessor,
  textAfterAnchor,
  sectionSpeech,
  createVerifier
}
