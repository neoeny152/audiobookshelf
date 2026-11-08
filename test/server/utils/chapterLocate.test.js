const { expect } = require('chai')
const sinon = require('sinon')

const Logger = require('../../../server/Logger')
const chapterSnap = require('../../../server/utils/chapterSnap')
const chapterSnapRunner = require('../../../server/utils/chapterSnapRunner')
const { LADDER, LADDER_GIVE_UP, timedTokens, searchKey, findHeadings, startBefore, mergeWords, createLocator, _anchorCache } = require('../../../server/utils/chapterLocate')

/** Words for a book where chapter k's heading is spoken at headings[k]: filler every second, the heading two words */
function bookWords(headings) {
  const words = []
  for (let t = 0; t < 4000; t += 1) {
    const h = headings.find((x) => t >= x.at - 1 && t < x.at + 2)
    if (h) continue
    words.push([t, t + 0.6, 'filler'])
  }
  for (const h of headings) {
    words.push([h.at, h.at + 0.4, 'Chapter'])
    words.push([h.at + 0.4, h.at + 0.9, `${h.n}.`])
  }
  return words.sort((a, b) => a[0] - b[0])
}

function fakeClient(words, { transcribeError = null } = {}) {
  return {
    mapFiles: sinon.spy((timeline) => timeline.map((t) => ({ path: t.path, offset: t.offset, duration: t.duration }))),
    transcribe: sinon.spy(async ({ ranges }) => {
      if (transcribeError) throw transcribeError
      return { model: 'base.en', results: ranges.map(({ start, length }) => ({ start, length, text: '', words: words.filter((w) => w[0] >= start && w[0] < start + length) })) }
    })
  }
}

const timeline = chapterSnap.buildTimeline([{ duration: 4000, metadata: { path: '/books/b/book.mp3' } }])
const titles = ['Opening', 'Chapter 1', 'Chapter 2', 'Chapter 3']

describe('chapterLocate', () => {
  beforeEach(() => {
    sinon.stub(Logger, 'info')
    sinon.stub(Logger, 'warn')
    sinon.stub(Logger, 'debug')
    _anchorCache.clear()
  })
  afterEach(() => sinon.restore())

  describe('helpers', () => {
    it('keeps word times on tokens and joins spoken compound numbers', () => {
      const toks = timedTokens([
        [1, 1.5, 'Chapter'],
        [1.5, 2, 'twenty'],
        [2, 2.4, 'one.'],
        [3, 3.5, 'Chapter'],
        [3.5, 4, '22.']
      ])
      expect(toks.map((t) => [t.tok, t.start])).to.deep.equal([
        ['chapter', 1],
        ['21', 1.5],
        ['chapter', 3],
        ['22', 3.5]
      ])
    })

    it('searches heading titles and named titles, not front matter or a bare heading word', () => {
      expect(searchKey('Chapter 12')).to.deep.equal({ key: ['chapter', '12'], exactFirst: true })
      expect(searchKey('Prologue')).to.deep.equal({ key: ['prologue'], exactFirst: true })
      expect(searchKey('The House of Mars')).to.deep.equal({ key: ['house', 'mars'], exactFirst: false })
      expect(searchKey('Dedication')).to.equal(null)
      expect(searchKey('Opening Credits')).to.equal(null)
      expect(searchKey('Chapter')).to.equal(null)
      expect(searchKey('Helldiver')).to.equal(null)
      expect(searchKey('One')).to.deep.equal({ key: ['1'], exactFirst: true, isolated: true })
    })

    it('finds "chapter 1" but not inside "chapter 12"', () => {
      const toks = timedTokens([
        [1, 1.4, 'Chapter'],
        [1.4, 1.8, '12'],
        [9, 9.4, 'chapter'],
        [9.4, 9.8, 'one']
      ])
      expect(findHeadings(toks, searchKey('Chapter 1')).map((h) => h.start)).to.deep.equal([9])
    })

    it('finds a bare number heading only where it is read out alone (Nothing To See Here "One")', () => {
      const toks = timedTokens([
        [20, 20.4, 'You'],
        [32.19, 32.5, '1'],
        [35.09, 35.5, 'In'],
        [36.11, 36.33, 'of'],
        [36.33, 37.1, '1995,'],
        [37.21, 37.6, 'just'],
        [46.71, 47.07, 'four'],
        [47.07, 47.19, 'or'],
        [47.19, 47.39, 'five'],
        [47.39, 47.6, 'one'],
        [47.61, 47.8, 'year']
      ])
      expect(findHeadings(toks, searchKey('One')).map((h) => h.start)).to.deep.equal([32.19])
      expect(findHeadings(toks, searchKey('Five')).map((h) => h.start)).to.deep.equal([])
      // the window's edge: no neighbour, not counted
      expect(
        findHeadings(
          timedTokens([
            [32.19, 32.5, 'One.'],
            [35, 35.4, 'In']
          ]),
          searchKey('One')
        )
      ).to.deep.equal([])
    })

    it('starts leadSec before the heading, or halfway into a short gap', () => {
      const words = [
        [0, 1, 'end.'],
        [3, 3.4, 'Chapter']
      ]
      expect(startBefore(words, { start: 3, word: 1 }, 0.25)).to.equal(2.75)
      expect(
        startBefore(
          [
            [0, 2.9, 'end'],
            [3, 3.4, 'Chapter']
          ],
          { start: 3, word: 1 },
          0.25
        )
      ).to.be.closeTo(2.95, 1e-9)
    })
    it('merges another window without doubling its words, and keeps what the longer clip dropped', () => {
      // The Man Made of Smoke, Prologue: the 35 s and the 120 s window both hold the first sentence
      const words = [
        [38.06, 38.5, 'Zarzah.'],
        [65.1, 65.5, 'It'],
        [65.5, 65.62, 'could'],
        [80, 80.4, 'kept']
      ]
      mergeWords(words, [
        [38.1, 38.5, 'Zarzah'],
        [65.12, 65.5, 'It'],
        [65.52, 65.64, 'could'],
        [100, 100.4, 'later']
      ])
      // Peck & Peck: "kept" is only in the first window
      expect(words.map((w) => w[2]).join(' ')).to.equal('Zarzah. It could kept later')
      // the same text further away is another word
      mergeWords(words, [[66.5, 66.7, 'It']])
      expect(words.map((w) => w[2]).join(' ')).to.equal('Zarzah. It could It kept later')
    })
  })

  describe('createLocator', () => {
    const proposals = (list) => Object.freeze(list.map(([index, start]) => Object.freeze({ index, originalStart: start, proposedStart: start, reason: 'nearest-longest-pause', confidence: 'high', pause: null })))

    it('leaves a start where the heading is heard and moves one whose heading is further away', async () => {
      const client = fakeClient(
        bookWords([
          { n: 1, at: 1000 },
          { n: 2, at: 2045 },
          { n: 3, at: 3000 }
        ])
      )
      const locator = createLocator({ titles, client, cacheKey: 'li-1' })
      const { verdicts, warnings } = await locator.verify({
        proposals: proposals([
          [1, 999.5],
          [2, 2000],
          [3, 2999.6]
        ]),
        timeline,
        signal: null
      })
      expect(warnings).to.deep.equal([])
      expect(verdicts.map((v) => v.index)).to.deep.equal([1, 2, 3])
      // heard where proposed: the runner gets the heading (and leaves a start that is already on its pause)
      expect(verdicts[0]).to.include({ start: 999.75, headingAt: 1000 })
      expect(verdicts[0].speech).to.include({ heading: true }).and.not.have.property('located')
      // chapter 2: 45 s late of the first window, found in the 60 s rung
      expect(verdicts[1].start).to.be.closeTo(2044.75, 1e-9)
      expect(verdicts[1].headingAt).to.equal(2045)
      expect(verdicts[1].speech).to.include({ heading: true, located: true })
      // the first window around chapter 2 (35 s), then the wider one
      expect(client.transcribe.callCount).to.equal(4)
    })

    it('predicts the next chapters with the offset of the last heading found', async () => {
      const client = fakeClient(
        bookWords([
          { n: 1, at: 1100 },
          { n: 2, at: 2100 },
          { n: 3, at: 3100 }
        ])
      )
      const locator = createLocator({ titles, client, cacheKey: 'li-2' })
      const { verdicts } = await locator.verify({
        proposals: proposals([
          [1, 1000],
          [2, 2000],
          [3, 3000]
        ]),
        timeline,
        signal: null
      })
      expect(verdicts.map((v) => v.start)).to.deep.equal([1099.75, 2099.75, 3099.75])
      // chapter 1 needed the 180 s rung; chapters 2 and 3 were in the first window around the predicted start
      expect(client.transcribe.callCount).to.equal(3 + 1 + 1)
    })

    it('keeps the anchors for the next batch of the same book', async () => {
      const words = bookWords([
        { n: 1, at: 1100 },
        { n: 2, at: 2100 },
        { n: 3, at: 3100 }
      ])
      await createLocator({ titles, client: fakeClient(words), cacheKey: 'li-3' }).verify({ proposals: proposals([[1, 1000]]), timeline, signal: null })
      const client = fakeClient(words)
      const { verdicts } = await createLocator({ titles, client, cacheKey: 'li-3' }).verify({ proposals: proposals([[3, 3000]]), timeline, signal: null })
      expect(verdicts[0].start).to.equal(3099.75)
      expect(client.transcribe.callCount).to.equal(1)
    })

    it('predicts a chapter not heard from the headings found around it', async () => {
      // chapter 2 is not read out; chapters 1 and 3 are found 100 s after their reference starts
      const client = fakeClient(
        bookWords([
          { n: 1, at: 1100 },
          { n: 3, at: 3100 }
        ])
      )
      const { verdicts } = await createLocator({ titles, client, cacheKey: 'li-p' }).verify({
        proposals: proposals([
          [1, 1000],
          [2, 2000],
          [3, 3000]
        ]),
        timeline,
        signal: null
      })
      expect(verdicts[1]).to.include({ index: 2, start: 2099.75, headingAt: 2099.75, predicted: true })
      expect(verdicts[1].speech).to.include({ heading: false, predicted: true })
      expect(verdicts[0]).to.not.have.property('predicted')
    })

    it('keys anchors on the caller reference starts when the snap re-anchored them', async () => {
      const client = fakeClient(
        bookWords([
          { n: 1, at: 1100 },
          { n: 2, at: 2100 }
        ])
      )
      // re-anchored starts (originalStart) are off by a growing amount; the reference starts carry a steady +100 s
      const list = Object.freeze([Object.freeze({ index: 1, originalStart: 1010, referenceStart: 1000, proposedStart: 1010, reason: 'nearest-longest-pause', confidence: 'high', pause: null }), Object.freeze({ index: 2, originalStart: 2050, referenceStart: 2000, proposedStart: 2050, reason: 'nearest-longest-pause', confidence: 'high', pause: null })])
      const { verdicts } = await createLocator({ titles, client, cacheKey: 'li-k' }).verify({ proposals: list, timeline, signal: null })
      expect(verdicts.map((v) => v.start)).to.deep.equal([1099.75, 2099.75])
      // chapter 2 was in the first window around 2000 + 100
      expect(client.transcribe.callCount).to.equal(3 + 1)
    })

    it('reports a heading not found anywhere as not heard, without moving', async () => {
      const client = fakeClient(bookWords([]))
      const { verdicts } = await createLocator({ titles, client }).verify({ proposals: proposals([[1, 1000]]), timeline, signal: null })
      expect(verdicts[0]).to.not.have.property('start')
      expect(verdicts[0].speech).to.include({ heading: false })
    })

    it('leaves chapters it has no time for unchecked, for the next batch', async () => {
      let t = 0
      const client = fakeClient(
        bookWords([
          { n: 1, at: 1000 },
          { n: 2, at: 2000 }
        ])
      )
      client.transcribe = sinon.spy(async (args) => {
        t += 28000
        return fakeClient(
          bookWords([
            { n: 1, at: 1000 },
            { n: 2, at: 2000 }
          ])
        ).transcribe(args)
      })
      const locator = createLocator({ titles, client, now: () => t, deadlineMs: 30000 })
      const { verdicts, warnings } = await locator.verify({
        proposals: proposals([
          [1, 999.5],
          [2, 1999.5],
          [3, 2999.5]
        ]),
        timeline,
        signal: null
      })
      expect(verdicts.map((v) => v.index)).to.deep.equal([1])
      expect(warnings[0]).to.match(/time limit reached: 2 chapters not checked/)
    })

    it('a first chapter whose wider search does not fit a fresh budget gets the verdict it has instead of stalling', async () => {
      let t = 0
      const client = fakeClient(bookWords([]))
      client.transcribe = sinon.spy(async (args) => {
        t += 20000
        return fakeClient(bookWords([])).transcribe(args)
      })
      const locator = createLocator({ titles, client, now: () => t, deadlineMs: 30000 })
      const { verdicts } = await locator.verify({
        proposals: proposals([
          [1, 999.5],
          [2, 1999.5]
        ]),
        timeline,
        signal: null
      })
      // chapter 1 is not heard in its first window and there is no time for the wider one: checked anyway
      expect(verdicts.map((v) => v.index)).to.deep.equal([1])
      expect(verdicts[0].speech.heading).to.equal(false)
    })

    it('does not widen the search when the first window hears a heading right at the start', async () => {
      // Peck & Peck: the narrator reads only the number, and the titles are two ahead ("Chapter 3" hears "One.")
      const words = []
      for (let t = 0; t < 4000; t += 1) if (![1000, 2000, 3000].some((at) => t >= at - 1 && t < at + 2)) words.push([t, t + 0.6, 'filler'])
      words.push([1000, 1000.5, 'One.'], [2000, 2000.5, 'Two.'], [3000, 3000.5, 'Three.'])
      words.sort((a, b) => a[0] - b[0])
      const client = fakeClient(words)
      const shifted = ['Opening', 'Chapter 3', 'Chapter 4', 'Chapter 5']
      const locator = createLocator({ titles: shifted, client, now: () => 0, deadlineMs: 600000 })
      const { verdicts } = await locator.verify({
        proposals: proposals([
          [1, 999.5],
          [2, 1999.5],
          [3, 2999.5]
        ]),
        timeline,
        signal: null
      })
      expect(verdicts.map((v) => v.speech.heard)).to.deep.equal(['Chapter 1', 'Chapter 2', 'Chapter 3'])
      // the first chapter widens once (one shift is no pattern yet), the next two stop at their first window
      expect(client.transcribe.callCount).to.equal(3 + 2)
      // and none of them is moved to a prediction
      expect(verdicts.every((v) => !v.predicted)).to.equal(true)
    })

    it('falls back to the plain speech check on a sidecar without /v1/transcribe', async () => {
      const error = Object.assign(new Error('Chapterbot POST /v1/transcribe returned 404'), { code: 'http_error', status: 404 })
      const fallback = { verify: sinon.spy(async () => ({ verdicts: [{ index: 1, speech: { heading: true } }], warnings: [] })) }
      const { verdicts } = await createLocator({ titles, client: fakeClient([], { transcribeError: error }), fallback }).verify({ proposals: proposals([[1, 1000]]), timeline, signal: null })
      expect(fallback.verify.calledOnce).to.equal(true)
      expect(verdicts).to.deep.equal([{ index: 1, speech: { heading: true } }])
    })

    it('starts from the anchors of an earlier chunk (seedAnchors): the first window already holds the heading', async () => {
      const client = fakeClient(
        bookWords([
          { n: 1, at: 1040 },
          { n: 2, at: 2040 }
        ])
      )
      // chapter 1 was located by the chunk before (1000 -> 1039.75); chapter 2's heading is 40 s after its start too
      const locator = createLocator({ titles, client, seedAnchors: [{ ref: 1000, found: 1039.75 }] })
      const { verdicts } = await locator.verify({ proposals: proposals([[2, 2000]]), timeline, signal: null })
      expect(verdicts[0]).to.include({ index: 2, headingAt: 2040 })
      // one transcription: no wider windows
      expect(client.transcribe.callCount).to.equal(1)
      expect(client.transcribe.firstCall.args[0].ranges[0].start).to.be.closeTo(2000 - 20, 1e-9)
      expect(client.transcribe.firstCall.args[0].ranges[0].start + client.transcribe.firstCall.args[0].ranges[0].length).to.be.closeTo(2039.75 + 15, 1e-9)
    })

    it('with a shared ladder budget, stops the wider searches after LADDER_GIVE_UP that found nothing', async () => {
      // Open Throat: the narrator reads no headings; every wider search (2 and 6 minute windows) finds nothing
      const client = fakeClient(bookWords([]))
      const ladder = { hits: 0, misses: 0 }
      const many = ['Opening', ...Array.from({ length: 6 }, (_, i) => `Chapter ${i + 1}`)]
      const { verdicts } = await createLocator({ titles: many, client, ladder }).verify({
        proposals: proposals([1, 2, 3, 4, 5, 6].map((i) => [i, i * 500])),
        timeline,
        signal: null
      })
      expect(verdicts).to.have.length(6)
      expect(ladder).to.deep.equal({ hits: 0, misses: LADDER_GIVE_UP })
      // first window for each, wider windows only for the first LADDER_GIVE_UP
      expect(client.transcribe.callCount).to.equal(6 + LADDER_GIVE_UP * LADDER.length)
    })

    it('reports a busy sidecar', async () => {
      const error = Object.assign(new Error('busy'), { code: 'http_error', status: 503 })
      const { verdicts, warnings } = await createLocator({ titles, client: fakeClient([], { transcribeError: error }) }).verify({
        proposals: proposals([
          [1, 1000],
          [2, 2000]
        ]),
        timeline,
        signal: null
      })
      expect(verdicts).to.deep.equal([])
      expect(warnings).to.deep.equal(['Speech check skipped: chapterbot is busy, 2 chapters not checked, try again later'])
    })
  })

  describe('in the snap runner', () => {
    // chapters at 1000/2000/3000; the 1.5 s pauses before the spoken headings sit 40 s after the given starts
    const bookPauses = [1038.5, 2038.5, 3038.5].map((s) => [s, s + 1.5])
    const detect = async ({ startSec, durationSec }) => {
      const lines = []
      for (const [s, e] of bookPauses) {
        const ls = s - startSec
        const le = e - startSec
        if (le <= 0 || ls >= durationSec) continue
        lines.push(`[silencedetect @ 0x1] silence_start: ${ls.toFixed(4)}`)
        lines.push(`[silencedetect @ 0x1] silence_end: ${le.toFixed(4)} | silence_duration: ${(le - ls).toFixed(4)}`)
      }
      return { lines }
    }
    const chapters = [0, 1000, 2000, 3000].map((start, id) => ({ id, title: titles[id], start }))

    it('moves a located start onto the pause before its heading', async () => {
      const client = fakeClient(
        bookWords([
          { n: 1, at: 1040.05 },
          { n: 2, at: 2040.05 },
          { n: 3, at: 3040.05 }
        ])
      )
      const result = await chapterSnapRunner.runSnap({
        libraryItemId: 'li-r',
        timeline,
        T: 4000,
        chapters,
        options: { ...chapterSnap.DEFAULT_OPTIONS, verify: true },
        detect,
        verifiers: [createLocator({ titles, client, cacheKey: 'li-r' })]
      })
      expect(result.chapters.slice(1).map((c) => [c.proposedStart, c.reason, c.confidence])).to.deep.equal([
        [1039.75, 'heading-located', 'high'],
        [2039.75, 'heading-located', 'high'],
        [3039.75, 'heading-located', 'high']
      ])
      expect(result.chapters[1]).to.include({ originalStart: 1000, delta: 39.75, changed: true })
      expect(result.chapters[1].speech).to.include({ heading: true, located: true })
      expect(result.options).to.include({ reanchor: true, locate: true })
    })

    it('puts a heading timed inside the silence before it (Whisper early) at the end of that silence', async () => {
      // the heading words come 0.8 s before the pauses end (1038.5-1040 etc.)
      const client = fakeClient(
        bookWords([
          { n: 1, at: 1039.2 },
          { n: 2, at: 2039.2 },
          { n: 3, at: 3039.2 }
        ])
      )
      const result = await chapterSnapRunner.runSnap({
        libraryItemId: 'li-h',
        timeline,
        T: 4000,
        chapters,
        options: { ...chapterSnap.DEFAULT_OPTIONS, verify: true },
        detect,
        verifiers: [createLocator({ titles, client, cacheKey: 'li-h' })]
      })
      expect(result.chapters.slice(1).map((c) => c.proposedStart)).to.deep.equal([1039.75, 2039.75, 3039.75])
    })

    it('puts a predicted start on the longest pause near the prediction, and leaves it without one', async () => {
      // chapter 2 is not read out: its pause (1.5 s) sits 40 s after the given start like the others
      const client = fakeClient(
        bookWords([
          { n: 1, at: 1040.05 },
          { n: 3, at: 3040.05 }
        ])
      )
      const result = await chapterSnapRunner.runSnap({
        libraryItemId: 'li-pr',
        timeline,
        T: 4000,
        chapters,
        options: { ...chapterSnap.DEFAULT_OPTIONS, verify: true },
        detect,
        verifiers: [createLocator({ titles, client, cacheKey: 'li-pr' })]
      })
      expect(result.chapters[2]).to.include({ proposedStart: 2039.75, reason: 'aligned-to-headings', confidence: 'medium' })
      expect(result.chapters[2].speech).to.include({ predicted: true })

      const noPause = await chapterSnapRunner.runSnap({
        libraryItemId: 'li-pr2',
        timeline,
        T: 4000,
        chapters,
        options: { ...chapterSnap.DEFAULT_OPTIONS, verify: true },
        detect: async ({ startSec, durationSec }) => (startSec < 2100 && startSec + durationSec > 1990 ? { lines: [] } : detect({ startSec, durationSec })),
        verifiers: [createLocator({ titles, client, cacheKey: 'li-pr2' })]
      })
      expect(noPause.chapters[2].reason).to.not.equal('aligned-to-headings')
    })

    it('a heading heard right after the pause the snap chose confirms it (heading-located)', async () => {
      // Orbital "Orbit 9": the snap moved the start 8 s to the pause before the heading, medium confidence (a move the
      // list does not predict); the transcript has the heading right after that pause
      const client = fakeClient(
        bookWords([
          { n: 1, at: 1040.05 },
          { n: 2, at: 2040.05 },
          { n: 3, at: 3040.05 }
        ])
      )
      const snapped = [0, 1032, 2032, 3032].map((start, id) => ({ id, title: titles[id], start }))
      const result = await chapterSnapRunner.runSnap({
        libraryItemId: 'li-a',
        timeline,
        T: 4000,
        chapters: snapped,
        options: { ...chapterSnap.DEFAULT_OPTIONS, verify: true },
        detect,
        verifiers: [createLocator({ titles, client })]
      })
      expect(result.chapters.slice(1).map((c) => [c.proposedStart, c.reason, c.confidence])).to.deep.equal([
        [1039.75, 'heading-located', 'high'],
        [2039.75, 'heading-located', 'high'],
        [3039.75, 'heading-located', 'high']
      ])

      // the same through placeLocatedStarts: a start already on that pause, rated medium by the snap
      const chapters = [0, 1039.75, 2039.75, 3039.75].map((start, index) => ({ index, originalStart: start - 8, proposedStart: start, reason: 'nearest-longest-pause', confidence: 'medium', pause: { start: start - 1.25, end: start + 0.25 }, speech: { heading: true } }))
      chapters[0].reason = 'first-chapter'
      const changed = await chapterSnapRunner.placeLocatedStarts({ chapters, verdicts: [{ index: 2, start: 2039.8, headingAt: 2040.05 }], timeline, T: 4000, options: chapterSnap.DEFAULT_OPTIONS, detect })
      expect([...changed.keys()]).to.deep.equal([2])
      expect(changed.get(2)).to.include({ proposedStart: 2039.75, reason: 'heading-located', confidence: 'high' })
    })

    it('a near prediction only slides the start to the end of the pause it is in, keeping its reason and confidence', async () => {
      // The Man Made of Smoke, Prologue: no "Prologue" is read; the start lies in the 7.85 s pause after the credits
      const chapters = [0, 1039, 2039.75].map((start, index) => ({ index, originalStart: start, proposedStart: start, reason: index ? 'inside-pause' : 'first-chapter', confidence: 'high', pause: index ? { start: start - 1, end: start + 0.5 } : null, speech: null }))
      const changed = await chapterSnapRunner.placeLocatedStarts({ chapters, verdicts: [{ index: 1, start: 1039.6, headingAt: 1039.6, predicted: true, predictedNear: true }], timeline, T: 4000, options: chapterSnap.DEFAULT_OPTIONS, detect })
      expect(changed.get(1)).to.include({ proposedStart: 1039.75, reason: 'inside-pause', confidence: 'high' })
    })

    it('does not move a located start past a neighbour', async () => {
      // chapter 2's heading is heard before chapter 1's located start
      const client = fakeClient(
        bookWords([
          { n: 1, at: 1040.05 },
          { n: 2, at: 1030 },
          { n: 3, at: 3040.05 }
        ])
      )
      const result = await chapterSnapRunner.runSnap({
        libraryItemId: 'li-o',
        timeline,
        T: 4000,
        chapters: [0, 1000, 1060, 3000].map((start, id) => ({ id, title: titles[id], start })),
        options: { ...chapterSnap.DEFAULT_OPTIONS, verify: true },
        // no pauses: every start stays where it was given until the speech check moves it
        detect: async () => ({ lines: [] }),
        verifiers: [createLocator({ titles, client })]
      })
      expect(result.chapters[1]).to.include({ reason: 'heading-located', proposedStart: 1039.825 })
      expect(result.chapters[2]).to.include({ reason: 'no-pause-in-window', proposedStart: 1060 })
      expect(result.chapters[2].speech.located).to.equal(false)
    })
  })
})
