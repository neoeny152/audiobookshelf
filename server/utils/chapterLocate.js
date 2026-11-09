/**
 * Chapter heading search (snap option `locate`, on with the speech check): find each chapter's spoken heading in a
 * transcript around its proposed start and put the start just before it.
 *
 * The plain speech check listens 8 s before and 10 s after each proposed start, so a start that is more than a few
 * seconds off is only reported ("not heard"), never fixed. Here the sidecar transcribes a window around a predicted
 * start (with word timestamps) and the heading words are searched in it, widening the window step by step
 * (LADDER) when they are not found. Every heading found is an anchor: the next chapters are predicted with its offset,
 * so a reference list that drifts by minutes still lands in the first, small window. Anchors are kept per book for an
 * hour (ANCHOR_TTL_MS), so the next speech batch of the same book starts from them.
 *
 * Only titles whose words would be read out are searched: a heading title ("Chapter 12", "Part II", "Prologue"), a bare
 * number ("One", read out alone between pauses) or a named title of at least two words, and never front or back matter
 * (isHeadingExpected). A credits section ("End Credits", "Credits") has its closing words searched instead, in the
 * first window ("This has been...", "This concludes the reading of...", see creditsStart): they are its heading.
 * Anything else gets the plain verdict from the same transcript. A found heading moves the start to `leadSec` before the heading word (or half
 * the gap to the previous word when that is shorter); chapterSnapRunner then puts it on the pause before the word.
 *
 * A heading read right before the start: the list puts some starts in the gap after their heading, when the narrator
 * reads it and then pauses ("...my only witness. Thursday." then the chapter gap; "Alice. Died 2019. One." after the
 * part name). The heading word (the chapter's number for "Chapter 12" or "Part 2", the title of a one word title, a bare
 * number) is found there when it is the last thing said before the start, said alone after a pause (tailKey,
 * headingJustBefore); the start moves to just before it. Only in the first window, and never where the plain check
 * already heard the heading at the start.
 *
 * A chapter whose heading is not found (not read out, or Whisper missed its words) is predicted from the headings
 * found around it (their offsets interpolated by reference time): when that prediction is more than PREDICT_MIN_MOVE
 * from where it was proposed, the verdict carries `start` with `predicted: true`, and chapterSnapRunner moves it onto
 * the longest pause near the prediction (reason aligned-to-headings), or leaves it when there is none. A closer
 * prediction is sent with `predictedNear: true`: the start only moves to the end of that pause when it already lies in
 * it (the same silence, so it plays the same).
 *
 * The transcript taken at a prediction is searched for the chapter's own heading too (headingNear): a heading the
 * wider windows missed (their long transcriptions can drop a word read after a long pause) is a found heading there,
 * not a prediction.
 */

const Logger = require('../Logger')
const chapterbotClient = require('./chapterbotClient')
const speech = require('./chapterbotSpeech')
const chapterSnap = require('./chapterSnap')

/** First window: this much before and after the predicted start (covers the 8 s / 10 s verify clips) */
const FIRST_BEFORE = 20
const FIRST_AFTER = 15
/** A bare number heading is found only with at least this much silence on both sides */
const ISOLATED_GAP_SEC = 0.4
/** With a shared ladder budget: wider searches that find nothing before the rest of the book skips them */
const LADDER_GIVE_UP = 3
/** Wider windows (seconds each side) tried in turn when the heading is not in the first one */
const LADDER = [60, 180]
/** Budget estimate per request: fixed cost plus per second of audio (base.en on the test box: ~30x real time) */
const EST_MS_PER_REQUEST = 1500
const EST_MS_PER_AUDIO_SEC = 45
/** A found heading this close to the proposed start does not move it (the snap already put it on the right pause) */
const SAME_START_SEC = 0.6
/** A chapter not heard is moved to the prediction from its neighbours only when the two disagree by more than this */
const PREDICT_MIN_MOVE = 3
const BEFORE_SEC = 8
const AFTER_SEC = 10
/** A word that ends this soon after a start is still before it */
const WORD_END_SLACK = 0.1
const ANCHOR_TTL_MS = 60 * 60 * 1000
const MAX_CACHED_BOOKS = 50

/** cacheKey -> {at, anchors: Map<ref rounded to 0.01, found>} */
const anchorCache = new Map()

function cachedAnchors(cacheKey, now) {
  if (!cacheKey) return new Map()
  const entry = anchorCache.get(cacheKey)
  if (entry && now - entry.at < ANCHOR_TTL_MS) return entry.anchors
  const anchors = new Map()
  anchorCache.set(cacheKey, { at: now, anchors })
  if (anchorCache.size > MAX_CACHED_BOOKS) anchorCache.delete(anchorCache.keys().next().value)
  return anchors
}

/**
 * Transcript words -> tokens with times. A word can give several tokens ("1-2" -> "1", "2") or none (punctuation);
 * "twenty" "one" become one "21", as in chapterbotSpeech.tokens. With `garbledHeadings`, a named heading word Whisper
 * wrote one letter off and said as a clause of its own ("Prolong." for "Prologue.") is that heading word.
 *
 * @param {[number, number, string][]} words
 * @param {{garbledHeadings?: boolean}} [opts]
 * @returns {{tok: string, start: number, end: number, word: number}[]}
 */
function timedTokens(words, { garbledHeadings = false } = {}) {
  const out = []
  words.forEach(([start, end, text], word) => {
    for (const tok of speech.tokens(text, { garbledHeadings }))
      out.push({
        tok,
        start,
        end,
        word,
        numberWord: /^[a-z]/i.test(
          String(text)
            .trim()
            .replace(/^[^a-z0-9]+/i, '')
        )
      })
  })
  // "twenty" "one" spoken as two words
  const merged = []
  for (let i = 0; i < out.length; i++) {
    const cur = out[i]
    const next = out[i + 1]
    if (next && cur.numberWord && next.numberWord && /^[2-9]0$/.test(cur.tok) && /^[1-9]$/.test(next.tok) && next.word === cur.word + 1) {
      merged.push({ ...cur, tok: String(Number(cur.tok) + Number(next.tok)), end: next.end })
      i++
    } else merged.push(cur)
  }
  return merged
}

/**
 * The words of a title that are searched for, and whether the first one is a heading word ("chapter", "part"...),
 * which has to match exactly. Null when the title is not worth searching.
 *
 * @param {string} title
 * @returns {{key: string[], exactFirst: boolean}|null}
 */
function searchKey(title) {
  if (!speech.isHeadingExpected(title)) return null
  const all = speech.tokens(String(title || '').replace(/^\s*\d+\.\s*/, '')).filter((t) => !['the', 'a', 'of'].includes(t))
  if (!all.length) return null
  const heading = /^(chapter|prologue|epilogue|interlude|part)$/.test(all[0])
  if (heading) {
    // "Chapter 12" needs its number; "Prologue" stands alone
    if ((all[0] === 'chapter' || all[0] === 'part') && all.length < 2) return null
    // a named heading ("Prologue") is also found where Whisper wrote it one letter off ("Prolong."), as the speech check
    // hears it (chapterbotSpeech.garbledNamedHeading)
    const garbled = all[0] !== 'chapter' && all[0] !== 'part' && !speech.tokens(title).some((t) => speech.garbledNamedHeading(t))
    return { key: all.slice(0, 2), exactFirst: true, ...(garbled ? { garbledHeadings: true } : {}) }
  }
  // a bare number ("One", "12"): read out alone, so it only counts where it stands alone between pauses
  if (all.length === 1 && /^\d+$/.test(all[0])) return { key: all, exactFirst: true, isolated: true }
  if (all.length < 2) return null
  return { key: all.slice(0, 3), exactFirst: false }
}

/**
 * The heading word looked for right before a start (headingJustBefore): the number of "Chapter 12" / "Part Two" / "12",
 * or the word of a one word title ("Thursday", "Interstitial"); null for anything else (longer titles have searchKey).
 *
 * @param {string} title
 * @returns {{key: string[], exactFirst: boolean, isolated: boolean}|null}
 */
function tailKey(title) {
  if (!speech.isHeadingExpected(title)) return null
  const all = speech.tokens(String(title || '').replace(/^\s*\d+\.\s*/, ''))
  if (all.length === 2 && /^(chapter|part)$/.test(all[0]) && /^\d+$/.test(all[1])) return { key: [all[1]], exactFirst: true, isolated: true }
  if (all.length === 1) return { key: all, exactFirst: true, isolated: true }
  return null
}

/**
 * The heading read right before a start: a tailKey word that is the last word said before the start (nothing else is
 * said between its end and the start), alone between pauses (findHeadings isolated), within FIRST_BEFORE of it.
 *
 * @param {[number, number, string][]} words
 * @param {{key: string[], exactFirst: boolean, isolated: boolean}} key
 * @param {number} start
 * @returns {{start: number, word: number}|null}
 */
function headingJustBefore(words, key, start) {
  const toks = timedTokens(words)
  const lastBefore = toks.filter((t) => t.end <= start + WORD_END_SLACK).pop()
  if (!lastBefore) return null
  const hit = findHeadings(toks, key).find((h) => h.word === lastBefore.word)
  return hit && start - hit.start <= FIRST_BEFORE ? hit : null
}

/** A section named for the credits ("End Credits", "Credits", "Closing Credits"): its closing words are searched */
const CREDITS_TITLE_RE = /\bcredits?\b/i
/** Words of a transcript window read as the clip after (or before) a sentence start, as the plain check's clips */
const CREDITS_CLIP_WORDS = 30

function isCreditsTitle(title) {
  return CREDITS_TITLE_RE.test(String(title || '')) && !speech.isHeadingExpected(title)
}

/**
 * Where the closing credits begin in a transcript window, for a credits section (isCreditsTitle), which has no heading
 * to search: the first word of a sentence that the credits open (chapterbotSpeech.creditsAtStart on the words from it
 * on and the words before it: "This has been...", "This concludes the reading of...", with none of the credits before
 * it). A start in the middle of the book's last sentence ("I say | with a soft angelic smile. This concludes the reading
 * of The Perfect Divorce") or inside the credits ("This has been a Hachette Audio production of | The Goldfinch.") moves
 * to it. The one nearest `center` when there are several, between `lo` and `hi`.
 *
 * @param {[number, number, string][]} words
 * @param {number} lo
 * @param {number} hi
 * @param {number} center
 * @returns {{start: number, word: number}|null}
 */
function creditsStart(words, lo, hi, center) {
  let best = null
  for (let k = 0; k < words.length; k++) {
    // a sentence starts at the window's first word or after a word that ends one
    if (k > 0 && !/[.!?]["'”’)]*$/.test(String(words[k - 1][2]).trim())) continue
    const at = words[k][0]
    if (at < lo || at > hi) continue
    const before = words
      .slice(Math.max(0, k - CREDITS_CLIP_WORDS), k)
      .map((w) => String(w[2]).trim())
      .join(' ')
    const after = words
      .slice(k, k + CREDITS_CLIP_WORDS)
      .map((w) => String(w[2]).trim())
      .join(' ')
    if (!speech.creditsAtStart(before, after)) continue
    if (!best || Math.abs(at - center) < Math.abs(best.start - center)) best = { start: at, word: k }
  }
  return best
}

/**
 * Times of the heading in the transcript: each place where the key words follow one another.
 *
 * An `isolated` key (a bare number heading) is only found where nothing is said within ISOLATED_GAP_SEC before or
 * after it: a number in the prose ("I'd turned 28,", "four or five times") runs on into the next word.
 *
 * @param {ReturnType<typeof timedTokens>} toks
 * @param {{key: string[], exactFirst: boolean, isolated?: boolean}} search
 * @returns {{start: number, word: number}[]}
 */
function findHeadings(toks, { key, exactFirst, isolated = false }) {
  const hits = []
  for (let i = 0; i + key.length <= toks.length; i++) {
    // numbers match exactly (tokenMatch), so "chapter 1" is not found in "chapter 12"
    const ok = key.every((t, k) => (k === 0 && exactFirst ? toks[i].tok === t : speech.tokenMatch(toks[i + k].tok, t)))
    if (!ok) continue
    if (isolated) {
      const last = toks[i + key.length - 1]
      const prev = i > 0 ? toks[i - 1] : null
      const next = i + key.length < toks.length ? toks[i + key.length] : null
      // the window's first or last word has no known neighbour: not alone for sure
      if (!prev || !next) continue
      if (toks[i].start - prev.end < ISOLATED_GAP_SEC || next.start - last.end < ISOLATED_GAP_SEC) continue
    }
    hits.push({ start: toks[i].start, word: toks[i].word })
  }
  return hits
}

/**
 * Start just before the heading word: leadSec before it, or half the gap to the previous word when that is shorter.
 *
 * @param {[number, number, string][]} words
 * @param {{start: number, word: number}} hit
 * @param {number} leadSec
 */
function startBefore(words, hit, leadSec) {
  const prev = hit.word > 0 ? words[hit.word - 1] : null
  if (!prev) return Math.max(0, hit.start - leadSec)
  const gap = hit.start - prev[1]
  if (gap <= 0) return hit.start
  return Math.max(0, hit.start - Math.min(leadSec, gap / 2))
}

/**
 * The chapter's own heading (searchKey) in a transcript, between `lo` and `hi`, the one nearest `center`; null for a
 * title that is not searched.
 *
 * @param {[number, number, string][]} words
 * @param {string} title
 * @param {number} lo
 * @param {number} hi
 * @param {number} center
 * @returns {{start: number, word: number}|null}
 */
function headingNear(words, title, lo, hi, center) {
  const search = searchKey(title)
  if (!search) return null
  const hits = findHeadings(timedTokens(words), search).filter((h) => h.start >= lo && h.start <= hi)
  hits.sort((a, b) => Math.abs(a.start - center) - Math.abs(b.start - center))
  return hits[0] || null
}

/**
 * The words before and after a start. Whisper often times the first word after a silence a little early (inside the
 * silence, before the start), so a word belongs after the start when it ends after it.
 */
function clipsAround(words, start) {
  const pick = (from, to) =>
    words
      .filter((w) => w[1] > from && w[1] <= to)
      .map((w) => w[2].trim())
      .join(' ')
  return { before: pick(start - BEFORE_SEC, start + WORD_END_SLACK), after: pick(start + WORD_END_SLACK, start + AFTER_SEC) }
}

/**
 * Heard chapter number minus the title's ("Chapter 3" / "3" / "Chapter Three: Rain" heard as "Chapter 1" -> -2), or
 * null when either has no chapter number or they agree.
 *
 * @param {string} title
 * @param {string|null} heard - speech.heard
 * @returns {number|null}
 */
function headingShift(title, heard) {
  const h = /^Chapter (\d+)$/.exec(heard || '')
  const t = /^\s*(?:chapter\s+)?0*(\d+)\b/i.exec(String(title || '')) || /^Chapter (\d+)$/.exec(speech.heardHeading(String(title || '')) || '')
  if (!h || !t) return null
  const d = Number(h[1]) - Number(t[1])
  return d === 0 ? null : d
}

const referenceOf = (p) => (Number.isFinite(p.referenceStart) ? p.referenceStart : p.originalStart)

/** A word of another window this close to one already there, with the same text, is the same word */
const SAME_WORD_SEC = 0.6
const wordKey = (w) =>
  String(w[2])
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, '')

/**
 * Add a window's words to the ones transcribed before. Whisper times the same words a little differently in another
 * clip, so a word already there (same text within SAME_WORD_SEC) is not added again ("It It could could be"); every
 * other word is kept from both windows, since a longer clip sometimes drops a stretch the shorter one had (Peck & Peck:
 * the 2 and 6 minute windows lost the bonus interview's first sentence after a long pause).
 */
function mergeWords(into, words) {
  for (const w of words) {
    const key = wordKey(w)
    if (!into.some((x) => Math.abs(x[0] - w[0]) < SAME_WORD_SEC && wordKey(x) === key)) into.push(w)
  }
  into.sort((a, b) => a[0] - b[0])
}

/**
 * Locating verifier. Same seam and budget rules as chapterbotSpeech.createVerifier; verdicts may carry `start` (the
 * located start) and `headingAt` (the heading word's time).
 *
 * @param {Object} params
 * @param {string[]} params.titles
 * @param {string} [params.bookTitle] - the book's title, to recognise file labels (chapterbotSpeech.fileLabels)
 * @param {Set<string>} [params.skipReasons]
 * @param {number} [params.leadSec]
 * @param {string} [params.cacheKey] - per book (and audio); anchors found are reused by the next batch
 * @param {Object} [params.client]
 * @param {() => number} [params.now]
 * @param {number} [params.deadlineMs]
 * @param {number} [params.maxStarts]
 * @param {Function} [params.fallback] - plain verify({proposals, timeline, signal}) for a sidecar without /v1/transcribe
 * @param {{hits: number, misses: number}} [params.ladder] - shared across the requests of one book (the auto pipeline's
 *   chunks): after LADDER_GIVE_UP wider searches that found nothing and none that found a heading, the wider windows are
 *   skipped (the narrator does not read the headings; each search costs 8 minutes of transcription)
 * @param {{ref: number, found: number}[]} [params.seedAnchors] - headings found before (e.g. by an earlier chunk of
 *   the auto pipeline's speech check, which keeps its verdicts across restarts): reference start -> located start
 */
function createLocator({ titles, bookTitle = '', skipReasons = new Set(), leadSec = 0.25, cacheKey = null, client = chapterbotClient, now = Date.now, deadlineMs = speech.VERIFY_DEADLINE_MS, maxStarts = speech.MAX_VERIFY_STARTS, fallback = null, seedAnchors = [], ladder = null }) {
  // file labels ("The Housemaid - 03") are searched for the heading left in them; a pure label names none, so nothing
  // is searched for it (its words are the book's title, which the opening credits say), see chapterbotSpeech.fileLabels
  const assessor = speech.speechAssessor(titles, { bookTitle })
  const deadlineAt = now() + deadlineMs
  const cost = (sec) => EST_MS_PER_REQUEST + EST_MS_PER_AUDIO_SEC * sec

  return {
    async verify({ proposals, timeline, signal }) {
      const warnings = []
      const wanted = proposals.filter((p) => p.index > 0 && p.proposedStart >= 1 && !skipReasons.has(p.reason))
      if (!wanted.length) return { verdicts: [], warnings }

      let files
      try {
        files = client.mapFiles(timeline)
      } catch (error) {
        Logger.warn(`[ChapterLocate] Not sending audio to chapterbot: ${error.message}`)
        warnings.push('Speech check skipped: the audio files are outside the configured chapterbot path map')
        return { verdicts: [], warnings }
      }
      if (!files.length) {
        warnings.push('Speech check skipped: no audio files')
        return { verdicts: [], warnings }
      }
      const total = timeline.reduce((s, t) => Math.max(s, t.offset + t.duration), 0)

      const checked = wanted.slice(0, maxStarts)
      if (wanted.length > checked.length) {
        warnings.push(`Speech check limited to ${maxStarts} chapters per request: ${wanted.length - checked.length} not checked. Resend with "indexes" set to the rest to check them.`)
      }

      const anchors = cachedAnchors(cacheKey, now())
      for (const a of seedAnchors) if (Number.isFinite(a?.ref) && Number.isFinite(a?.found)) anchors.set(Math.round(a.ref * 100) / 100, a.found)
      const nearestAnchors = (ref) => {
        let before = null
        let after = null
        for (const [r, found] of anchors) {
          if (r <= ref && (!before || r > before.r)) before = { r, d: found - r }
          if (r > ref && (!after || r < after.r)) after = { r, d: found - r }
        }
        return { before, after }
      }
      /** offset (found - reference) of the nearest anchor before `ref` (else after it), or null: for searching ahead */
      const driftAt = (ref) => {
        const { before, after } = nearestAnchors(ref)
        return (before || after)?.d ?? null
      }
      /** offset interpolated between the anchors on both sides of `ref`, or the one side there is, or null */
      const driftBetween = (ref) => {
        const { before, after } = nearestAnchors(ref)
        if (before && after) return before.d + ((ref - before.r) * (after.d - before.d)) / (after.r - before.r)
        return (before || after)?.d ?? null
      }

      const transcribe = async (from, to) => {
        const start = Math.max(0, from)
        const length = Math.min(to, total) - start
        if (length <= 0.5) return []
        const remaining = deadlineAt - now()
        const { results } = await client.transcribe({ files, ranges: [{ start, length }], signal, timeoutMs: Math.max(1000, remaining) })
        return results[0]?.words || []
      }

      const verdicts = []
      /** chapters whose heading was not found, for the prediction from their neighbours */
      const unconfirmed = []
      let notChecked = 0
      let located = 0
      let lastShift = null
      for (let k = 0; k < checked.length; k++) {
        const p = checked[k]
        if (signal?.aborted) break
        const title = assessor.head(p.index)
        // the list's closing run, where the book's closing words make a start back matter (speech.atListEnd)
        const atEnd = speech.atListEnd(titles, p.index)
        const search = title === null ? null : searchKey(title)
        // anchors are kept on the caller's reference times: a reference list's offsets against the audio are steadier
        // there than on the re-anchored ones, whose rate past the last part file is only an estimate
        const ref = referenceOf(p)
        const drift = driftAt(ref)
        const center = drift === null ? p.proposedStart : ref + drift
        const firstFrom = Math.min(center, p.proposedStart) - FIRST_BEFORE
        const firstTo = Math.max(center, p.proposedStart) + FIRST_AFTER
        if (deadlineAt - now() < cost(firstTo - firstFrom)) {
          notChecked = checked.length - k
          break
        }

        const words = []
        let hit = null
        let settled = false
        try {
          mergeWords(words, await transcribe(firstFrom, firstTo))
          if (!search) {
            const tail = title === null ? null : tailKey(title)
            const atStart = tail ? clipsAround(words, p.proposedStart) : null
            if (tail && !assessor.assess(p.index, atStart.before, atStart.after).heading) hit = headingJustBefore(words, tail, p.proposedStart)
            // a credits section: where its closing words begin (creditsStart), in the first window only
            if (!hit && title !== null && isCreditsTitle(title)) {
              hit = creditsStart(words, firstFrom, firstTo, center)
              // the credits heard right at the start settle it: not moved to a prediction from the headings around it
              if (!hit) {
                const plainAtStart = clipsAround(words, p.proposedStart)
                settled = speech.creditsAtStart(plainAtStart.before, plainAtStart.after)
              }
            }
          }
          if (search) {
            const pick = (ws, lo, hi) => {
              const hits = findHeadings(timedTokens(ws, { garbledHeadings: !!search.garbledHeadings }), search).filter((h) => h.start >= lo && h.start <= hi)
              hits.sort((a, b) => Math.abs(a.start - center) - Math.abs(b.start - center))
              return hits[0] || null
            }
            hit = pick(words, firstFrom, firstTo)
            const tail = hit ? null : tailKey(title)
            // the first window already shows a heading right at the proposed start (a bare "12." for "Chapter 12", a
            // composite heading, or another chapter's): the start is a chapter start, wider windows find nothing better
            // (they cost a 2 and a 6 minute transcription per chapter)
            const atStart = hit ? null : clipsAround(words, p.proposedStart)
            const plainAtStart = atStart ? assessor.assess(p.index, atStart.before, atStart.after, { atEnd }) : null
            // another chapter's heading settles it only when the one before was off by the same number (the titles are
            // shifted, see chapterPlan.retitleFromSpeech; a drifting list does not land on chapter starts like that)
            const shift = plainAtStart && !plainAtStart.late && !plainAtStart.early ? headingShift(title, plainAtStart.heard) : null
            // so do the book's closing words right at a start in the list's closing run ("The end.", the credits): the
            // start is the back matter's, there is no heading to look for
            settled = !!plainAtStart && !plainAtStart.late && !plainAtStart.early && (plainAtStart.heading || (atEnd && plainAtStart.expected === false) || (shift !== null && shift === lastShift))
            lastShift = shift
            // the heading read right before the start, then the gap the start sits in
            if (!hit && tail && !plainAtStart?.heading) hit = headingJustBefore(words, tail, p.proposedStart)
            // a book whose wider searches keep finding nothing does not read its headings: stop paying for them
            const ladderOff = !!ladder && ladder.hits === 0 && ladder.misses >= LADDER_GIVE_UP
            let laddered = false
            for (const w of LADDER) {
              if (hit || settled || ladderOff) break
              laddered = true
              const from = center - w
              const to = center + w
              if (deadlineAt - now() < cost(to - from)) {
                // out of time for the wider search: leave this chapter for the next batch rather than call it not heard,
                // unless it is the first of this request (a fresh budget does not fit the search either: the next batch
                // would stall on it, so it gets the verdict of the windows it has)
                if (verdicts.length) hit = undefined
                break
              }
              mergeWords(words, await transcribe(from, to))
              hit = pick(words, from, to)
            }
            if (ladder && laddered && hit !== undefined) {
              if (hit) ladder.hits++
              else ladder.misses++
            }
          }
        } catch (error) {
          if (signal?.aborted) break
          if (error.status === 404 && fallback && k === 0) {
            // a sidecar that predates /v1/transcribe: the plain speech check
            Logger.info('[ChapterLocate] Chapterbot has no /v1/transcribe, using the plain speech check')
            return fallback.verify({ proposals, timeline, signal })
          }
          const left = checked.length - k
          if (error.code === 'timeout') {
            // the request's time budget ran out: the client sends the chapters left in its next batch
            Logger.info(`[ChapterLocate] Speech check stopped at the time budget, ${left} chapters left for the next batch`)
            notChecked = left
          } else {
            Logger.warn(`[ChapterLocate] Speech check failed: ${error.message}`)
            warnings.push(error.status === 503 || error.status === 429 ? `Speech check skipped: chapterbot is busy, ${left} chapters not checked, try again later` : `Speech check failed: ${left} chapters not checked`)
          }
          break
        }
        if (hit === undefined) {
          notChecked = checked.length - k
          break
        }

        let start = p.proposedStart
        const verdict = { index: p.index }
        // the heading read after a spoken lead-in at the start of the file the start sits on: the file start stays
        // (chapterSnap.fileLeadIn), the heading confirms it
        const leadInAt = hit ? chapterSnap.fileLeadIn(p, hit.start, timeline) : null
        if (hit) {
          const found = leadInAt !== null ? p.proposedStart : startBefore(words, hit, leadSec)
          anchors.set(Math.round(ref * 100) / 100, found)
          // chapterSnapRunner puts the start on the pause before the heading, and leaves it when it is already there
          verdict.start = found
          verdict.headingAt = hit.start
          if (leadInAt !== null) verdict.leadIn = true
          if (Math.abs(found - p.proposedStart) > SAME_START_SEC) {
            start = found
            located++
          }
        }
        // the plain verdict, heard at the (possibly located) start; a found heading word always opens the after-clip
        const clips = clipsAround(words, hit ? Math.min(leadInAt !== null ? hit.start : start, hit.start - 2 * WORD_END_SLACK) : start)
        const sp = assessor.assess(p.index, clips.before, clips.after, { atEnd })
        if (start !== p.proposedStart) sp.located = true
        // how long the lead-in before the heading runs (the speech was heard at the heading, not at the start)
        if (leadInAt !== null) sp.leadIn = Math.round((hit.start - p.proposedStart) * 10) / 10
        verdict.speech = sp
        if (sp.late || sp.early) verdict.confidence = 'low'
        verdicts.push(verdict)
        // a start settled by the first window is not moved to a prediction from its neighbours
        if (!hit && !settled) unconfirmed.push({ p, verdict })
      }

      // chapters not heard: where the headings found around them say they should be
      let predicted = 0
      for (const { p, verdict } of unconfirmed) {
        const ref = referenceOf(p)
        const drift = driftBetween(ref)
        if (drift === null) continue
        const at = ref + drift
        if (at <= 0 || at >= total) continue
        verdict.start = at
        verdict.headingAt = at
        verdict.predicted = true
        if (Math.abs(at - p.proposedStart) <= PREDICT_MIN_MOVE) {
          verdict.predictedNear = true
          continue
        }
        predicted++
        // what is heard there (placing it on a pause moves it by a few seconds at most)
        if (deadlineAt - now() >= cost(BEFORE_SEC + AFTER_SEC + 4)) {
          try {
            const near = await transcribe(at - BEFORE_SEC - 2, at + AFTER_SEC + 2)
            // the chapter's own heading in this transcript: found after all (the wider windows' long transcriptions can
            // drop a heading read after a long pause that this short one has, The Green Mile "content. | CHAPTER VI.")
            const hit = headingNear(near, titles[p.index], at - BEFORE_SEC - 2, at + AFTER_SEC + 2, at)
            if (hit) {
              predicted--
              delete verdict.predicted
              delete verdict.predictedNear
              delete verdict.confidence
              const leadInAt = chapterSnap.fileLeadIn(p, hit.start, timeline)
              const found = leadInAt !== null ? p.proposedStart : startBefore(near, hit, leadSec)
              verdict.start = found
              verdict.headingAt = hit.start
              if (leadInAt !== null) verdict.leadIn = true
              const moved = Math.abs(found - p.proposedStart) > SAME_START_SEC
              if (moved) located++
              const clips = clipsAround(near, Math.min(leadInAt !== null ? hit.start : moved ? found : p.proposedStart, hit.start - 2 * WORD_END_SLACK))
              const sp = speech.assessSpeech(titles[p.index], clips.before, clips.after)
              if (moved) sp.located = true
              if (leadInAt !== null) sp.leadIn = Math.round((hit.start - p.proposedStart) * 10) / 10
              verdict.speech = sp
              if (sp.late || sp.early) verdict.confidence = 'low'
              continue
            }
            const clips = clipsAround(near, at)
            // heardAt: where it was heard, so a start placed on a pause away from it is not confirmed by it
            verdict.speech = { ...assessor.assess(p.index, clips.before, clips.after, { atEnd: speech.atListEnd(titles, p.index) }), predicted: true, heardAt: Math.round(at * 1000) / 1000 }
            if (verdict.speech.late || verdict.speech.early) verdict.confidence = 'low'
            else delete verdict.confidence
          } catch (error) {
            if (signal?.aborted) break
            Logger.debug(`[ChapterLocate] Transcript at the predicted start failed: ${error.message}`)
          }
        }
      }
      if (notChecked > 0) warnings.push(`Speech check time limit reached: ${notChecked} chapters not checked. Resend with "indexes" set to them to check them.`)
      if (located || predicted) Logger.info(`[ChapterLocate] Found ${located} chapter headings away from their proposed starts, predicted ${predicted} more from the headings around them`)
      return { verdicts, warnings }
    }
  }
}

module.exports = {
  LADDER,
  LADDER_GIVE_UP,
  PREDICT_MIN_MOVE,
  timedTokens,
  searchKey,
  isCreditsTitle,
  creditsStart,
  tailKey,
  headingJustBefore,
  findHeadings,
  headingNear,
  startBefore,
  mergeWords,
  headingShift,
  createLocator,
  /** for tests */
  _anchorCache: anchorCache
}
