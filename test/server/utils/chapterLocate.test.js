const { expect } = require('chai')
const sinon = require('sinon')

const Logger = require('../../../server/Logger')
const chapterSnap = require('../../../server/utils/chapterSnap')
const chapterSnapRunner = require('../../../server/utils/chapterSnapRunner')
const { LADDER, LADDER_GIVE_UP, timedTokens, searchKey, tailKey, headingJustBefore, findHeadings, headingNear, startBefore, mergeWords, isCreditsTitle, creditsStart, createLocator, _anchorCache } = require('../../../server/utils/chapterLocate')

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
      expect(searchKey('Prologue')).to.deep.equal({ key: ['prologue'], exactFirst: true, garbledHeadings: true })
      expect(searchKey('Interlude Quasar')).to.deep.equal({ key: ['interlude', 'quasar'], exactFirst: true, garbledHeadings: true })
      expect(searchKey('The House of Mars')).to.deep.equal({ key: ['house', 'mars'], exactFirst: false })
      expect(searchKey('Dedication')).to.equal(null)
      expect(searchKey('Opening Credits')).to.equal(null)
      expect(searchKey('Chapter')).to.equal(null)
      expect(searchKey('Helldiver')).to.equal(null)
      expect(searchKey('One')).to.deep.equal({ key: ['1'], exactFirst: true, isolated: true })
    })

    it('headingNear: the own heading nearest the center, never another chapter heading or an unsearched title', () => {
      const ws = [
        [10, 10.4, 'content.'],
        [11.3, 11.8, 'CHAPTER'],
        [11.8, 12.1, 'VI.'],
        [13.8, 14, 'I'],
        [20, 20.4, 'Chapter'],
        [20.4, 20.8, '16.']
      ]
      expect(headingNear(ws, 'Chapter 6', 0, 30, 12)).to.deep.include({ start: 11.3 })
      expect(headingNear(ws, 'Chapter 6', 12, 30, 12)).to.equal(null)
      expect(headingNear(ws, 'Chapter 1', 0, 30, 12)).to.equal(null)
      expect(headingNear(ws, 'Chapter 16', 0, 30, 12)).to.deep.include({ start: 20 })
      expect(headingNear(ws, 'Dedication', 0, 30, 12)).to.equal(null)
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
      expect(verdicts[1].speech).to.include({ heading: false, predicted: true, heardAt: 2099.75 })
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

    describe("the book's closing words at a start in the list's closing run (The Keyhole \"Chapter 48\" on \"The end.\")", () => {
      // chapters 1 and 2 read their headings 100 s after their reference starts; at 3000 s the narrator says "The end."
      const words = bookWords([
        { n: 1, at: 1100 },
        { n: 2, at: 2100 }
      ])
        .filter((w) => !(w[0] >= 2999 && w[0] < 3002))
        .concat([
          [3000, 3000.3, 'The'],
          [3000.3, 3000.8, 'end.']
        ])
        .sort((a, b) => a[0] - b[0])
      const list = () =>
        proposals([
          [1, 1000],
          [2, 2000],
          [3, 3000]
        ])

      it('settle the start: back matter, no wider search, no move to a prediction', async () => {
        const client = fakeClient(words)
        const { verdicts } = await createLocator({ titles: ['Opening', 'Chapter 1', 'Chapter 2', 'Chapter 3', 'End Credits'], client, cacheKey: 'li-end' }).verify({ proposals: list(), timeline, signal: null })
        expect(verdicts[2]).to.include({ index: 3 }).and.not.have.any.keys('start', 'predicted')
        expect(verdicts[2].speech).to.include({ heading: false, expected: false })
        // chapter 1 widened to the 180 s rung, chapter 2 was in the first window around its prediction, chapter 3 too
        expect(client.transcribe.callCount).to.equal(3 + 1 + 1)
      })

      it('elsewhere in the list the same start is still predicted from its neighbours', async () => {
        const client = fakeClient(words)
        const { verdicts } = await createLocator({ titles: ['Opening', 'Chapter 1', 'Chapter 2', 'Chapter 3', 'Chapter 4'], client, cacheKey: 'li-end2' }).verify({ proposals: list(), timeline, signal: null })
        expect(verdicts[2]).to.include({ index: 3, predicted: true })
        expect(verdicts[2].speech).to.include({ expected: true })
      })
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

    it('a predicted start whose own heading is in the transcript taken there is a found heading (heading-located)', async () => {
      // The Green Mile "Chapter 6": the long search windows lost "CHAPTER VI." read after the 4 s chapter gap, so the start
      // was predicted from its neighbours; the short transcript at the prediction has it ("content Chapter | 6 I had known")
      const words = bookWords([
        { n: 1, at: 1040.05 },
        { n: 2, at: 2040.05 },
        { n: 3, at: 3040.05 }
      ])
      const client = fakeClient(words)
      const transcribe = client.transcribe
      client.transcribe = sinon.spy(async (req) => {
        const out = await transcribe(req)
        if (req.ranges[0].length > 30) out.results[0].words = out.results[0].words.filter((w) => !(w[0] >= 2040 && w[0] < 2041))
        return out
      })
      const result = await chapterSnapRunner.runSnap({
        libraryItemId: 'li-gm',
        timeline,
        T: 4000,
        chapters,
        options: { ...chapterSnap.DEFAULT_OPTIONS, verify: true },
        detect,
        verifiers: [createLocator({ titles, client, cacheKey: 'li-gm' })]
      })
      expect(result.chapters[2]).to.include({ proposedStart: 2039.75, reason: 'heading-located', confidence: 'high' })
      expect(result.chapters[2].speech).to.include({ heading: true, heard: 'Chapter 2', located: true })
      expect(result.chapters[2].speech).to.not.have.property('predicted')
    })

    it('a predicted start stays a prediction when the transcript there has no heading of its own', async () => {
      // only the next chapter's heading is read near the prediction of chapter 2 (and "Chapter 12" for chapter 1 is no hit)
      const words = bookWords([
        { n: 1, at: 1040.05 },
        { n: 3, at: 3040.05 }
      ]).concat([
        [2041, 2041.4, 'Chapter'],
        [2041.4, 2041.9, '3.']
      ])
      words.sort((a, b) => a[0] - b[0])
      const client = fakeClient(words)
      const { verdicts } = await createLocator({ titles, client, cacheKey: 'li-gm2' }).verify({
        proposals: Object.freeze([1, 2, 3].map((index) => Object.freeze({ index, originalStart: index * 1000, proposedStart: index * 1000, reason: 'nearest-longest-pause', confidence: 'high', pause: null }))),
        timeline,
        signal: null
      })
      const v2 = verdicts.find((v) => v.index === 2)
      expect(v2).to.include({ predicted: true })
    })

    it('a near prediction only slides the start to the end of the pause it is in, keeping its reason and confidence', async () => {
      // The Man Made of Smoke, Prologue: no "Prologue" is read; the start lies in the 7.85 s pause after the credits
      const chapters = [0, 1039, 2039.75].map((start, index) => ({ index, originalStart: start, proposedStart: start, reason: index ? 'inside-pause' : 'first-chapter', confidence: 'high', pause: index ? { start: start - 1, end: start + 0.5 } : null, speech: null }))
      const changed = await chapterSnapRunner.placeLocatedStarts({ chapters, verdicts: [{ index: 1, start: 1039.6, headingAt: 1039.6, predicted: true, predictedNear: true }], timeline, T: 4000, options: chapterSnap.DEFAULT_OPTIONS, detect })
      expect(changed.get(1)).to.include({ proposedStart: 1039.75, reason: 'inside-pause', confidence: 'high' })
    })

    describe('a heading two list entries share (The Martian "Chapter 1" + "Log Entry: Sol 6")', () => {
      // the list puts "Chapter 1" 1.3 s before "Log Entry: Sol 6" (on the file start); both open with the one spoken
      // "Chapter 1, Log Entry, Sol 6." 2.7 s into that file, with no pause anywhere near (a music bed). The snap moved
      // "Chapter 1" 24 s back onto the silence before the opening credits; its heading is found after the next start
      const noPauses = async () => ({ lines: [] })
      const make = ({ nextHeard = 'Chapter 1', nextStart = 27.881, ref = 26.544 } = {}) => [
        { index: 0, originalStart: 0, proposedStart: 0, reason: 'first-chapter', confidence: 'high', pause: null, speech: null },
        { index: 1, originalStart: ref, proposedStart: 2.209, reason: 'nearest-longest-pause', confidence: 'low', pause: { start: 0, end: 2.459 }, speech: { heading: true, late: false, early: false, heard: 'Chapter 1', located: true } },
        { index: 2, originalStart: nextStart, proposedStart: nextStart, reason: 'no-pause-in-window', confidence: 'none', pause: null, speech: { heading: true, late: false, early: false, heard: nextHeard } },
        { index: 3, originalStart: 809.3, proposedStart: 809.3, reason: 'inside-pause', confidence: 'high', pause: { start: 806.7, end: 811.9 }, speech: { heading: true, heard: 'Chapter 2' } }
      ]
      const verdicts = [{ index: 1, start: 30.29, headingAt: 30.54 }]
      const place = (chapters) => chapterSnapRunner.placeLocatedStarts({ chapters, verdicts, timeline, T: 4000, options: chapterSnap.DEFAULT_OPTIONS, detect: noPauses })

      it('puts the start back on its source start, on no pause and not confirmed', async () => {
        const changed = await place(make())
        expect([...changed.keys()]).to.deep.equal([1])
        expect(changed.get(1)).to.include({ proposedStart: 26.544, reason: 'no-pause-in-window', confidence: 'none', pause: null })
      })

      it('leaves the snap start when the next chapter hears another heading, starts after the heading, or the source start is far before it', async () => {
        expect((await place(make({ nextHeard: 'Chapter 2' }))).size).to.equal(0)
        expect((await place(make({ nextHeard: null }))).size).to.equal(0)
        expect((await place(make({ nextStart: 31.2, ref: 26.544 }))).size).to.equal(0)
        expect((await place(make({ ref: 20.1, nextStart: 27.881 }))).size).to.equal(0)
        // Martian "Chapter 2" + "Sol 7": both in one pause, the first one high where the snap put it (heading-lookback 1 s
        // before the source start): its heading after the next start does not move it
        const pair = make()
        Object.assign(pair[1], { proposedStart: 25.9, reason: 'heading-lookback', confidence: 'high', pause: { start: 24, end: 26.15 } })
        expect((await place(pair)).size).to.equal(0)
        const near = make()
        Object.assign(near[1], { proposedStart: 24.1 })
        expect((await place(near)).size).to.equal(0)
      })
    })

    describe('a file that opens with a spoken lead-in before its heading (Listen for the Lie)', () => {
      // one file per chapter; each episode file opens with "Listen for the Lie podcast with Ben Owens." and reads its
      // title about 8 s in, after a 2 s pause: the file start is the chapter start, not the pause before the title
      const files = chapterSnap.buildTimeline([300, 300, 300].map((duration, k) => ({ duration, metadata: { path: `/books/l/${k + 1}.mp3` } })))
      const leadTitles = ['Episode One', "Maya's Interview Unedited Segment", 'Final Episode']
      const leadIn = 'Listen for the Lie podcast with Ben Owens.'.split(' ')
      const words = []
      for (let t = 0; t < 900; t++) if (!(t % 300 === 299 || (t > 0 && t % 300 < 12))) words.push([t, t + 0.6, 'filler'])
      for (const b of [300, 600]) {
        leadIn.forEach((w, k) => words.push([b + 1 + k * 0.6, b + 1.5 + k * 0.6, w]))
        const title = leadTitles[b / 300].split(' ')
        title.forEach((w, k) => words.push([b + 7.9 + k * 0.5, b + 8.3 + k * 0.5, k === title.length - 1 ? `${w}.` : w]))
      }
      words.sort((a, b) => a[0] - b[0])
      // the silence across each file joint, and the pause between the lead-in and the title
      const leadPauses = [300, 600].flatMap((b) => [
        [b - 1.2, b + 0.3],
        [b + 5.6, b + 7.8]
      ])
      const leadDetect = async ({ startSec, durationSec }) => {
        const lines = []
        for (const [s, e] of leadPauses) {
          const ls = s - startSec
          const le = e - startSec
          if (le <= 0 || ls >= durationSec) continue
          lines.push(`[silencedetect @ 0x1] silence_start: ${Math.max(0, ls).toFixed(4)}`)
          lines.push(`[silencedetect @ 0x1] silence_end: ${Math.min(durationSec, le).toFixed(4)} | silence_duration: ${(Math.min(durationSec, le) - Math.max(0, ls)).toFixed(4)}`)
        }
        return { lines }
      }
      // detect runs per file: map the book-time pauses onto the file's own clock
      const detectPerFile = async ({ path, startSec, durationSec, ...rest }) => {
        const track = files.find((t) => t.path === path)
        return leadDetect({ startSec: (track ? track.offset : 0) + startSec, durationSec, ...rest })
      }

      it('keeps the start on the file start and confirms it with the heading heard after the lead-in', async () => {
        const client = fakeClient(words)
        const result = await chapterSnapRunner.runSnap({
          libraryItemId: 'li-lead',
          timeline: files,
          T: 900,
          chapters: [0, 300, 600].map((start, id) => ({ id, title: leadTitles[id], start })),
          options: { ...chapterSnap.DEFAULT_OPTIONS, verify: true },
          detect: detectPerFile,
          verifiers: [createLocator({ titles: leadTitles, client })]
        })
        for (const i of [1, 2]) {
          const c = result.chapters[i]
          expect(Math.abs(c.proposedStart - i * 300), `chapter ${i} at ${c.proposedStart}`).to.be.at.most(chapterSnap.SLACK)
          expect(c.reason).to.not.equal('heading-located')
          expect(c.confidence).to.equal('high')
          expect(c.speech).to.include({ heading: true, leadIn: 7.9 })
        }
      })

      it('placeLocatedStarts (the auto pipeline) leaves a start on its file start when the heading follows a lead-in', async () => {
        // the numbers of Listen for the Lie, chapter 49: file 49 starts at 19705.454, the title is heard at 19713.6
        const timeline2 = chapterSnap.buildTimeline([19705.454, 400, 400].map((duration, k) => ({ duration, metadata: { path: `/books/l/${k}.mp3` } })))
        const b = 19705.454
        const chapters = [
          { index: 0, originalStart: 0, proposedStart: 0, reason: 'first-chapter', confidence: 'high', pause: null, speech: null },
          { index: 1, originalStart: b, proposedStart: 19705.43, reason: 'inside-pause', confidence: 'high', pause: { start: 19704.9, end: 19705.68, crossesFileBoundary: true }, speech: { heading: true, leadIn: 8.1 } },
          { index: 2, originalStart: b + 400, proposedStart: b + 400, reason: 'inside-pause', confidence: 'high', pause: { start: b + 399.6, end: b + 400.2 }, speech: null }
        ]
        const pauseAt = async ({ path, startSec, durationSec }) => {
          const track = timeline2.find((t) => t.path === path)
          const s = 19711.2 - (track ? track.offset : 0) - startSec
          if (s < 0 || s >= durationSec) return { lines: [] }
          return { lines: [`[silencedetect @ 0x1] silence_start: ${s.toFixed(4)}`, `[silencedetect @ 0x1] silence_end: ${(s + 2.2).toFixed(4)} | silence_duration: 2.2000`] }
        }
        // with the locator's leadIn flag, and without it (placeLocated checks the file boundary itself)
        for (const verdict of [
          { index: 1, start: 19705.43, headingAt: 19713.6, leadIn: true },
          { index: 1, start: 19713.35, headingAt: 19713.6 }
        ]) {
          const changed = await chapterSnapRunner.placeLocatedStarts({ chapters, verdicts: [verdict], timeline: timeline2, T: b + 800, options: chapterSnap.DEFAULT_OPTIONS, detect: pauseAt })
          expect(changed.size, JSON.stringify(verdict)).to.equal(0)
        }
        // a start the source list puts at the heading (a book split into files anywhere) still moves onto that pause
        const elsewhere = chapters.map((c) => ({ ...c }))
        elsewhere[1].originalStart = 19713.3
        const changed = await chapterSnapRunner.placeLocatedStarts({ chapters: elsewhere, verdicts: [{ index: 1, start: 19713.35, headingAt: 19713.6 }], timeline: timeline2, T: b + 800, options: chapterSnap.DEFAULT_OPTIONS, detect: pauseAt })
        expect(changed.get(1)).to.include({ proposedStart: 19713.15, reason: 'heading-located' })
      })

      it('fileLeadIn: the file start and the source list both at the boundary, the heading later in the same file', () => {
        const b = 300
        const onIt = { proposedStart: 300.05, originalStart: 300, reason: 'inside-pause', pause: { start: 298.8, end: 300.3 } }
        expect(chapterSnap.fileLeadIn(onIt, 307.9, files)).to.equal(b)
        expect(chapterSnap.fileLeadIn({ ...onIt, reason: 'file-start', proposedStart: 300, originalStart: 302 }, 307.9, files)).to.equal(b)
        // the heading too far into the file, in the next file, or before the boundary
        expect(chapterSnap.fileLeadIn(onIt, 300 + chapterSnap.FILE_LEAD_IN_MAX + 1, files)).to.equal(null)
        expect(chapterSnap.fileLeadIn({ ...onIt, proposedStart: 599.9, originalStart: 599.9, pause: null }, 605, files)).to.equal(600)
        expect(chapterSnap.fileLeadIn(onIt, 299.5, files)).to.equal(null)
        // the source list puts the chapter elsewhere (files split at arbitrary points)
        expect(chapterSnap.fileLeadIn({ ...onIt, originalStart: 307.6 }, 307.9, files)).to.equal(null)
        // the start is not on the file start
        expect(chapterSnap.fileLeadIn({ ...onIt, proposedStart: 307.6, pause: { start: 305.6, end: 307.8 } }, 307.9, files)).to.equal(null)
        // a single-file book has no file start to keep
        expect(chapterSnap.fileLeadIn({ proposedStart: 1000, originalStart: 1000 }, 1008, timeline)).to.equal(null)
      })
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
  describe('a heading read right before the start (the list puts the start in the gap after it)', () => {
    const proposals = (list) => Object.freeze(list.map(([index, start]) => Object.freeze({ index, originalStart: start, proposedStart: start, reason: 'inside-pause', confidence: 'high', pause: null })))
    const longTimeline = chapterSnap.buildTimeline([{ duration: 20000, metadata: { path: '/books/b/book.mp3' } }])
    // Bury Our Bones in the Midnight Soil: "Alice: Died 2019" is read, then "One." (the "Chapter 1" after it), then the
    // chapter gap the Audible start sits in; the plain check heard "Alice. Died. 2019. 1." before the start and nothing after it
    const bury = [
      [8330.2, 8330.8, 'does'],
      [8330.8, 8331.0, 'not'],
      [8331.0, 8331.3, 'even'],
      [8331.3, 8331.6, 'notice.'],
      [8335.5, 8335.9, 'Alice.'],
      [8336.3, 8336.7, 'Died.'],
      [8337.0, 8337.8, '2019.'],
      [8339.4, 8339.8, 'One.'],
      [8342.4, 8342.7, 'When'],
      [8342.7, 8343.0, 'Alice'],
      [8343.0, 8343.4, 'wakes'],
      [8343.4, 8343.6, 'the'],
      [8343.6, 8343.9, 'day'],
      [8343.9, 8344.2, 'after']
    ]
    // My Husband: "...my only witness. Thursday." then the gap; the day is the section's title
    const myHusband = [
      [8936.6, 8937.0, 'night,'],
      [8937.0, 8937.3, 'my'],
      [8937.3, 8937.6, 'only'],
      [8937.6, 8938.2, 'witness.'],
      [8939.0, 8939.7, 'Thursday.'],
      [8944.0, 8944.3, 'My'],
      [8944.3, 8944.8, 'husband'],
      [8944.8, 8945.1, 'woke'],
      [8945.1, 8945.3, 'me']
    ]

    it('tailKey: the number of a "Chapter N" or "Part N" title, a bare number, a one word title; nothing else', () => {
      expect(tailKey('Chapter 1')).to.deep.equal({ key: ['1'], exactFirst: true, isolated: true })
      expect(tailKey('Part Two')).to.deep.equal({ key: ['2'], exactFirst: true, isolated: true })
      expect(tailKey('2012')).to.deep.equal({ key: ['2012'], exactFirst: true, isolated: true })
      expect(tailKey('Thursday')).to.deep.equal({ key: ['thursday'], exactFirst: true, isolated: true })
      expect(tailKey('Chapter 44: Jane')).to.equal(null)
      expect(tailKey('The Evening of the Feast')).to.equal(null)
      expect(tailKey('Acknowledgments')).to.equal(null)
    })

    it('headingJustBefore: only the last word said before the start, said alone', () => {
      expect(headingJustBefore(bury, tailKey('Chapter 1'), 8340.751)).to.include({ start: 8339.4 })
      expect(headingJustBefore(myHusband, tailKey('Thursday'), 8940.809)).to.include({ start: 8939 })
      // not the last word before the start: the prose after it is
      expect(headingJustBefore(bury, tailKey('Chapter 1'), 8344.3)).to.equal(null)
      // another number
      expect(headingJustBefore(bury, tailKey('Chapter 2'), 8340.751)).to.equal(null)
      // run into the word before it ("on Thursday."): a word of the prose, not a heading
      const prose = myHusband.map((w) => (w[2] === 'Thursday.' ? [8938.3, 8939.0, 'Thursday.'] : w))
      expect(headingJustBefore(prose, tailKey('Thursday'), 8940.809)).to.equal(null)
    })

    it('moves the start to just before the heading, which then opens the chapter (Bury Our Bones "Chapter 1")', async () => {
      const client = fakeClient(bury)
      const { verdicts } = await createLocator({ titles: ['Alice: Died 2019', 'Chapter 1'], client }).verify({ proposals: proposals([[1, 8340.751]]), timeline: longTimeline, signal: null })
      expect(verdicts[0].start).to.be.closeTo(8339.15, 1e-9)
      expect(verdicts[0].headingAt).to.equal(8339.4)
      expect(verdicts[0].speech).to.include({ heading: true, located: true, late: false })
      // the first window had it: no wider search
      expect(client.transcribe.callCount).to.equal(1)
    })

    it('a one word title (My Husband "Thursday")', async () => {
      const client = fakeClient(myHusband)
      const { verdicts } = await createLocator({ titles: ['Wednesday', 'Thursday'], client }).verify({ proposals: proposals([[1, 8940.809]]), timeline: longTimeline, signal: null })
      expect(verdicts[0].start).to.be.closeTo(8938.75, 1e-9)
      expect(verdicts[0].speech).to.include({ heading: true, located: true })
    })

    it('leaves a start whose heading is heard right after it', async () => {
      const words = [...bury.filter((w) => w[2] !== 'One.'), [8342.0, 8342.3, 'One.']]
      const { verdicts } = await createLocator({ titles: ['Alice: Died 2019', 'Chapter 1'], client: fakeClient(words) }).verify({ proposals: proposals([[1, 8341.8]]), timeline: longTimeline, signal: null })
      expect(verdicts[0]).to.not.have.property('start')
      expect(verdicts[0].speech).to.include({ heading: true })
    })
  })

  describe('a credits section: its closing words are its heading (creditsStart)', () => {
    const bookTimeline = chapterSnap.buildTimeline([{ duration: 120000, metadata: { path: '/books/b/book.mp3' } }])
    const proposal = (index, start, over = {}) => Object.freeze({ index, originalStart: start, proposedStart: start, reason: 'aligned-to-headings', confidence: 'medium', pause: null, ...over })
    const line = (from, text, step = 0.3) => text.split(' ').map((w, k) => [Math.round((from + k * step) * 1000) / 1000, Math.round((from + k * step + step * 0.9) * 1000) / 1000, w])
    // The Perfect Divorce: the predicted start fell into the book's last sentence ("I say | with a soft angelic smile.")
    const perfectDivorce = [...line(34010.0, "poetic. I don't have a choice Caroline. It's just who I am. I say"), ...line(34015.5, 'with a soft angelic smile.'), ...line(34019.5, 'This concludes the reading of The Perfect Divorce by Geneva Rose. Copyright 2025 by Geneva Rose.')]
    // The Goldfinch: the Audible start is inside the credits, after "This has been a Hachette Audio production of"
    const goldfinch = [...line(116598.0, 'and the next.'), ...line(116603.0, 'This has been an Hachette Audio Production of'), ...line(116606.5, 'The Goldfinch. Written by Donna Tartt. Read by David Pitou. Produced and directed by Cheryl Smith.')]
    // Cursed Fates: the credits right after the last line of the book, where the start already is
    const cursedFates = (lastWord = 'you.') => [...line(94676.0, `his eyes blossom like the shadows in my soul. Only ${lastWord}`), ...line(94681.6, 'This has been Cursed Fates, Zodiac Academy Book 5, written by Caroline Peckham and Susanne Valenti.')]

    it('isCreditsTitle: a back matter title naming the credits', () => {
      expect(isCreditsTitle('End Credits')).to.equal(true)
      expect(isCreditsTitle('Credits')).to.equal(true)
      expect(isCreditsTitle('Closing Credits')).to.equal(true)
      expect(isCreditsTitle('Acknowledgments')).to.equal(false)
      expect(isCreditsTitle('Chapter 12: Credits')).to.equal(false)
    })

    it('creditsStart: the first word of the sentence the credits open, not a later credits line or the story', () => {
      expect(creditsStart(perfectDivorce, 34000, 34040, 34015)).to.include({ start: 34019.5 })
      expect(creditsStart(goldfinch, 116590, 116620, 116606)).to.include({ start: 116603 })
      // the story only
      expect(creditsStart(line(5000, 'She closed the door. That was the last time I saw him. I never went back.'), 4990, 5020, 5005)).to.equal(null)
    })

    it('The Perfect Divorce: a start in the last sentence moves to just before "This concludes the reading of..."', async () => {
      const client = fakeClient(perfectDivorce)
      const { verdicts } = await createLocator({ titles: ['Opening Credits', 'End Credits'], client }).verify({ proposals: Object.freeze([proposal(1, 34015.2)]), timeline: bookTimeline, signal: null })
      expect(verdicts[0].headingAt).to.equal(34019.5)
      expect(verdicts[0].start).to.be.closeTo(34019.25, 1e-9)
      expect(verdicts[0].speech).to.include({ expected: false, credits: true, located: true })
      expect(verdicts[0]).to.not.have.property('predicted')
      // the first window only
      expect(client.transcribe.callCount).to.equal(1)
    })

    it('The Goldfinch: a start inside the credits moves back to where they begin', async () => {
      const { verdicts } = await createLocator({ titles: ['Opening Credits', 'End Credits'], client: fakeClient(goldfinch) }).verify({ proposals: Object.freeze([proposal(1, 116606.0, { reason: 'no-pause-in-window', confidence: 'none' })]), timeline: bookTimeline, signal: null })
      expect(verdicts[0].start).to.be.closeTo(116602.75, 1e-9)
      expect(verdicts[0].speech).to.include({ credits: true, located: true })
    })

    it('Cursed Fates: credits right at the start confirm it there, not moved to the prediction from the headings around it', async () => {
      // the headings found before put the list 30 s early: a prediction would move the start
      const seedAnchors = [{ ref: 90000, found: 90030 }]
      const { verdicts } = await createLocator({ titles: ['Opening Credits', 'End Credits'], client: fakeClient(cursedFates()), seedAnchors }).verify({ proposals: Object.freeze([proposal(1, 94681.261, { originalStart: 94648.733 })]), timeline: bookTimeline, signal: null })
      expect(verdicts[0]).to.not.have.property('predicted')
      expect(verdicts[0].start).to.be.closeTo(94681.35, 1e-9)
      expect(verdicts[0].speech).to.include({ credits: true }).and.not.have.property('located')
    })

    it('credits heard at the start that open no sentence of the transcript still settle it (no prediction)', async () => {
      const seedAnchors = [{ ref: 90000, found: 90030 }]
      const { verdicts } = await createLocator({ titles: ['Opening Credits', 'End Credits'], client: fakeClient(cursedFates('you')), seedAnchors }).verify({ proposals: Object.freeze([proposal(1, 94681.261, { originalStart: 94648.733 })]), timeline: bookTimeline, signal: null })
      expect(verdicts[0]).to.not.have.property('start')
      expect(verdicts[0].speech).to.include({ credits: true })
    })

    it('another back matter title is not searched: it is predicted from the headings around it as before', async () => {
      const seedAnchors = [{ ref: 90000, found: 90030 }]
      const { verdicts } = await createLocator({ titles: ['Opening Credits', 'Acknowledgments'], client: fakeClient(cursedFates()), seedAnchors }).verify({ proposals: Object.freeze([proposal(1, 94681.261, { originalStart: 94648.733 })]), timeline: bookTimeline, signal: null })
      expect(verdicts[0]).to.include({ predicted: true })
    })

    it('a credits section with no credits in the window is not moved', async () => {
      const { verdicts } = await createLocator({ titles: ['Opening Credits', 'End Credits'], client: fakeClient(line(5000, 'She closed the door. That was the last time I saw him. I never went back.')) }).verify({ proposals: Object.freeze([proposal(1, 5004)]), timeline: bookTimeline, signal: null })
      expect(verdicts[0]).to.not.have.property('start')
      expect(verdicts[0].speech).to.not.have.property('credits')
    })
  })

  describe('a named heading Whisper wrote one letter off ("Prolong." for "Prologue.")', () => {
    // This Inevitable Ruin (Dungeon Crawler Carl 7), Prologue: base.en transcript of the first window (526.5-565.7 s);
    // the narrator reads "Prologue." after a 4.5 s pause (546.5-551.0 s), Whisper writes "Prolong."
    const ruinWords = [
      [536.82, 536.9, 'The'],
      [536.9, 537.06, 'kid'],
      [537.06, 537.36, 'deserved'],
      [537.36, 537.64, 'it.'],
      [539.38, 539.9, 'I'],
      [539.9, 540, 'think'],
      [540, 540.16, 'we'],
      [540.16, 540.32, 'all'],
      [540.32, 540.54, 'are,'],
      [540.66, 540.78, 'kiddo.'],
      [541.52, 542.04, "It's"],
      [542.04, 542.14, 'the'],
      [542.14, 542.32, 'first'],
      [542.32, 542.7, 'time'],
      [542.7, 542.82, 'in'],
      [542.82, 542.98, 'my'],
      [542.98, 543.28, 'life'],
      [543.28, 543.56, "I'm"],
      [543.56, 543.82, 'glad'],
      [543.82, 544.1, 'we'],
      [544.1, 544.34, 'live'],
      [544.34, 544.66, 'so'],
      [544.66, 545.18, 'far'],
      [545.18, 545.44, 'out'],
      [545.44, 545.54, 'in'],
      [545.54, 545.64, 'the'],
      [545.64, 545.86, 'middle'],
      [545.86, 545.96, 'of'],
      [545.96, 546.24, 'nowhere.'],
      [550.84, 551.36, 'Prolong.'],
      [553.78, 554.3, 'Christmas'],
      [554.3, 554.76, 'morning.'],
      [556.5, 556.78, 'Polly'],
      [556.78, 557.24, 'took'],
      [557.24, 557.48, 'another'],
      [557.48, 557.78, 'long'],
      [557.78, 558.18, 'drink'],
      [558.18, 558.4, 'of'],
      [558.4, 558.82, 'coffee.']
    ]
    const ruinTitles = ['Opening Credits', 'Epigraph', 'Prologue']
    const at = (start) => Object.freeze([Object.freeze({ index: 2, originalStart: start, proposedStart: start, reason: 'inside-pause', confidence: 'high', pause: null })])

    it('finds the heading in the first window and hears it there (no EARLY, no low confidence)', async () => {
      const client = fakeClient(ruinWords)
      const { verdicts } = await createLocator({ titles: ruinTitles, client, cacheKey: 'ruin-1' }).verify({ proposals: at(546.551), timeline, signal: null })
      expect(verdicts[0]).to.include({ index: 2, headingAt: 550.84 })
      expect(verdicts[0].start).to.be.closeTo(550.59, 1e-9)
      expect(verdicts[0].speech).to.include({ heading: true, early: false, late: false, heard: 'Prologue', located: true })
      expect(verdicts[0]).to.not.have.property('confidence')
      expect(verdicts[0]).to.not.have.property('predicted')
      // no 2 and 6 minute searches
      expect(client.transcribe.callCount).to.equal(1)
    })

    it('does not take "prolong" running on into prose for the heading', async () => {
      const prose = ruinWords.map((w) => (w[2] === 'Prolong.' ? [w[0], w[1], 'prolong'] : w))
      prose.splice(prose.findIndex((w) => w[2] === 'prolong') + 1, 0, [551.36, 551.5, 'it.'])
      const client = fakeClient(prose)
      const { verdicts } = await createLocator({ titles: ruinTitles, client, cacheKey: 'ruin-2' }).verify({ proposals: at(546.551), timeline, signal: null })
      expect(verdicts[0]).to.not.have.property('headingAt')
      expect(verdicts[0].speech).to.include({ heading: false })
    })

    it('does not hear a chapter heading in a garbled named one', () => {
      expect(findHeadings(timedTokens(ruinWords, { garbledHeadings: true }), searchKey('Chapter 1'))).to.deep.equal([])
      // without the option (a title that is not a named heading), the word is what Whisper wrote
      expect(timedTokens([[1, 1.5, 'Prolong.']]).map((t) => t.tok)).to.deep.equal(['prolong'])
      expect(timedTokens([[1, 1.5, 'Prolong.']], { garbledHeadings: true }).map((t) => t.tok)).to.deep.equal(['prologue'])
    })
  })
})
