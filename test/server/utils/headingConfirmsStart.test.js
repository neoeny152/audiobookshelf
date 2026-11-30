const { expect } = require('chai')
const sinon = require('sinon')

const Logger = require('../../../server/Logger')
const chapterbotSpeech = require('../../../server/utils/chapterbotSpeech')
const chapterSnap = require('../../../server/utils/chapterSnap')
const chapterSnapRunner = require('../../../server/utils/chapterSnapRunner')
const { AutoPipelineManager } = require('../../../server/managers/AutoPipelineManager')
const { REASONS } = chapterSnap

// The chapter's own heading heard right at its start confirms the start, whatever the pause length or the reason:
// the clips below are the stored speech checks of the lab sweep (heard-heading-still-medium)
describe('heading heard at the start confirms it (headingOpensClip, headingConfirmsStart)', () => {
  describe('headingOpensClip', () => {
    const opens = (title, before, after, prev = null) => chapterbotSpeech.headingOpensClip(title, before, after, prev)

    it('the heading as the first words after a sentence end (Play Dead, The Green Mile)', () => {
      expect(opens('Chapter 1', '.', 'Chapter 1 Savannah Medical Examiner John Casper believed in what some scientists')).to.equal(true)
      expect(opens('Chapter 1', 'Jingles lying on the linoleum in a spreading pool of his own blood.', 'Chapter 1 All this other writing aside, I have kept a little diary')).to.equal(true)
    })

    it('the chapter number said alone first ("1. Eden. October 30th." for "Chapter 1: Eden: October 30")', () => {
      expect(opens('Chapter 1: Eden: October 30', '.', '1. Eden. October 30th. Everybody lies and everybody dies.')).to.equal(true)
      expect(opens('Chapter 1', 'Charlotte. Dight. 1827.', 'One. Rome. It is true what they say')).to.equal(true)
    })

    it('a named heading after its date ("1961. Years of secrecy") or its list number ("61. Hannah Bauer")', () => {
      expect(opens('Years of Secrecy', 'Eating her music. Part 4. Blame.', '1961 Years of secrecy February 1961', 'Part IV: Blame')).to.equal(true)
      expect(opens('Sixty-One Hannah Bauer', 'Meet us here at 8 tomorrow.', '61. Hannah Bauer The toilet flushed. Signaling Christopher was awake.')).to.equal(true)
      expect(opens('Two', 'And I pulled them into my arms and I burst into flames.', 'Two. I never went back home.')).to.equal(true)
    })

    it('after the previous chapter heading that Whisper left without a full stop (Bunny, Six of Crows)', () => {
      const bunny = ['Chapter 28', 'Can I give you a key ages ago? Part 3', '28. In some ways, it is as though I never left.']
      expect(opens(...bunny, 'Part Three')).to.equal(true)
      // ...and only after the previous chapter's heading: a part heading of no chapter of its own runs across the start
      expect(opens(...bunny)).to.equal(false)
      expect(opens(...bunny, 'Chapter 27')).to.equal(false)
      expect(opens('21. Inej', 'on. Part 4. The Trick to Falling', '21. Inej Inej felt like she and Kaz had become twin soldiers', 'Part 4: The Trick to Falling')).to.equal(true)
      expect(opens('Chapter 46', 'Who the hell did I kill last night? Part 2.', '46. Wendy. You must th-', 'Chapter 45')).to.equal(false)
    })

    it('not after words before the heading: a lead-in or a split sentence ("the files of | Mark Watney. Diary of an AssCan")', () => {
      expect(opens('Diary of an AssCan', 'life. And now, some selections from the files of', 'Mark Watney. Diary of an Ask -Can November 13th. Holy crap.')).to.equal(false)
      expect(opens('Chapter 20', 'it will save your life for the price of a limb.', 'So said my uncle. Chapter 20. The House of Mars')).to.equal(false)
    })

    it('not where the start splits a sentence, the title or a number', () => {
      expect(opens("Pollard's Tavern", 'Her hands are trembling when I push through the door to', "Pollard's Tavern. I need a moment to gather myself")).to.equal(false)
      expect(opens('The Ring of Fire', 'and told me he would keep us safe. The', 'Ring of Fire March to December 1948 The year following')).to.equal(false)
      expect(opens('The Shadow of a Nightmare', 'swim team at my school. Part 3. Fear. 1947 to', '1949. The Shadow of a Nightmare. March to August.', 'Part III: Fear')).to.equal(false)
      expect(opens("Ballard's Mill: Tuesday, December 1", 'William Shakespeare Henry', "6 Ballard's Mill Tuesday December 1. One of the great")).to.equal(false)
    })

    it('not where the before-clip ends inside the heading (its word, list index or title word)', () => {
      // The Green Mile #50: "Chapter" | "6"
      expect(opens('Chapter 6', 'and with that we had to be content Chapter', '6 I had known the little door between the office')).to.equal(false)
      expect(opens('6. Nina', 'Leverage is all about knowing the difference. 6.', 'Nina The sick feeling in Nina’s stomach had nothing to')).to.equal(false)
      expect(opens('2. The Bridge, 1865', 'Ellie wanted that other woman from long ago. Chapter 2.', 'The Bridge, 1865. I am not dead.')).to.equal(false)
      expect(opens('TO: sybilvanantwerp@aol.com', 'Warm regards, Sibyl Van Antwerp. 2.', 'Sibylvan Antwerp at AOL.com From Customer Service')).to.equal(false)
    })

    it('not after the heading itself (the start is after it)', () => {
      expect(opens('Iona', 'Iona. 1817. Waterloo to Hampton Court.', 'Iona was floored by a wave of that particular feeling')).to.equal(false)
      expect(opens("My Husband's Wife", "I was just my husband's wife. My husband's wife.", "My husband's wife is an unforgiving")).to.equal(false)
    })

    it('a title that is only a number only as that number said alone; Whisper counting on noise is no heading', () => {
      expect(opens('003', 'what would Laurel’s life be like ten years ago.', 'Three children and not two?')).to.equal(false)
      expect(opens('Part IV Reaper', 'Just not this. 1.', '1. 2. 4. Reaper. 4. 3. 4. 4. 5. 4. 2. 4. 4.')).to.equal(false)
    })

    it('never where assessSpeech does not hear the heading, or hears it LATE or EARLY', () => {
      expect(opens('Chapter 5', 'And so it ended.', 'It was raining when the bus came, Chapter 5 of my life')).to.equal(false)
      expect(opens('Chapter 9', 'and the house went dark. Chapter 9.', 'The morning came slowly.')).to.equal(false)
    })

    it('leaves the verdict of assessSpeech as it was', () => {
      const v = chapterbotSpeech.assessSpeech('Chapter 28', 'ages ago? Part 3', '28. In some ways')
      expect(Object.keys(v)).to.have.members(['before', 'after', 'heading', 'late', 'early', 'heard', 'expected'])
    })
  })

  describe('headingConfirmsStart', () => {
    const pause = (start, end, more = {}) => ({ start, end, startClipped: false, endClipped: false, ...more })
    const speech = (before, after, more = {}) => ({ ...chapterbotSpeech.assessSpeech('Chapter 1', before, after), ...more })
    const inside = (more = {}) => ({ index: 1, reason: REASONS.INSIDE_PAUSE, originalStart: 100, proposedStart: 100, pause: pause(99.5, 100.5), speech: speech('.', 'Chapter 1 Savannah Medical Examiner'), ...more })

    it('a short pause inside the heading block, its heading right after it (inside-pause, 1.0 s: medium)', () => {
      const p = inside()
      expect(chapterSnap.confidenceFor(p)).to.equal('medium')
      expect(chapterSnap.headingConfirmsStart(p, 'Chapter 1')).to.equal(true)
    })

    it('a move a little more than HIGH_DELTA, or a start placed from the headings around it', () => {
      const moved = inside({ reason: REASONS.NEAREST_LONGEST_PAUSE, originalStart: 93, pause: pause(97, 100.25) })
      expect(chapterSnap.confidenceFor(moved)).to.equal('medium')
      expect(chapterSnap.headingConfirmsStart(moved, 'Chapter 1')).to.equal(true)
      // moved further than LOW_DELTA: another "Chapter 1" may be that far away
      expect(chapterSnap.headingConfirmsStart({ ...moved, originalStart: 80 }, 'Chapter 1')).to.equal(false)
      // the drift of the neighbours counts as for confidenceFor
      expect(chapterSnap.headingConfirmsStart({ ...moved, originalStart: 80, expectedDelta: 18 }, 'Chapter 1')).to.equal(true)
    })

    it('a predicted start only when the speech was heard in the pause the start ended on', () => {
      const predicted = (heardAt) => inside({ reason: REASONS.ALIGNED_TO_HEADINGS, originalStart: 98, speech: speech('.', 'Chapter 1 Savannah', { predicted: true, ...(heardAt === undefined ? {} : { heardAt }) }) })
      expect(chapterSnap.headingConfirmsStart(predicted(99.9), 'Chapter 1')).to.equal(true)
      expect(chapterSnap.headingConfirmsStart(predicted(102), 'Chapter 1')).to.equal(false)
      // stored before heardAt existed
      expect(chapterSnap.headingConfirmsStart(predicted(undefined), 'Chapter 1')).to.equal(false)
    })

    it('not speech heard elsewhere: at a located start that was not applied, or at the heading after a lead-in', () => {
      expect(chapterSnap.headingConfirmsStart(inside({ speech: speech('.', 'Chapter 1 Savannah', { located: true }) }), 'Chapter 1')).to.equal(false)
      expect(chapterSnap.headingConfirmsStart(inside({ speech: speech('.', 'Chapter 1 Savannah', { located: false }) }), 'Chapter 1')).to.equal(false)
      expect(chapterSnap.headingConfirmsStart(inside({ speech: speech('.', 'Chapter 1 Savannah', { leadIn: 4.2 }) }), 'Chapter 1')).to.equal(false)
    })

    it('not without a pause, with a pause whose end was not analysed, or for another reason', () => {
      expect(chapterSnap.headingConfirmsStart(inside({ reason: REASONS.NO_PAUSE_IN_WINDOW, pause: null }), 'Chapter 1')).to.equal(false)
      expect(chapterSnap.headingConfirmsStart(inside({ pause: pause(99.5, 100.5, { endClipped: true }) }), 'Chapter 1')).to.equal(false)
      expect(chapterSnap.headingConfirmsStart(inside({ reason: REASONS.ORDER_CONFLICT }), 'Chapter 1')).to.equal(false)
      expect(chapterSnap.headingConfirmsStart(inside({ speech: null }), 'Chapter 1')).to.equal(false)
    })

    it('a file-label list: the heading left in the label (listenedFor), never a pure label', () => {
      const labelled = { ...chapterbotSpeech.assessSpeech('Chapter 2', '.', 'Chapter 2. The rain came down'), listenedFor: 'Chapter 2' }
      expect(chapterSnap.headingConfirmsStart(inside({ speech: labelled }), '4 Chapter 2')).to.equal(true)
      const pure = chapterbotSpeech.assessLabelSpeech('.', 'Chapter 2. The rain came down')
      expect(pure.heading).to.equal(true)
      expect(chapterSnap.headingConfirmsStart(inside({ speech: pure }), 'Chapter 2')).to.equal(false)
    })

    it('not where the heading does not open the clip', () => {
      expect(chapterSnap.headingConfirmsStart(inside({ speech: speech('the files of', 'Mark Watney. Chapter 1 Savannah') }), 'Chapter 1')).to.equal(false)
    })
  })

  describe('in the snap with a speech check (chapter editor) and in the pipeline merge', () => {
    beforeEach(() => {
      sinon.stub(Logger, 'info')
      sinon.stub(Logger, 'warn')
      sinon.stub(Logger, 'error')
    })
    afterEach(() => sinon.restore())

    // two chapters after the first, each on a 1.0 s pause (medium)
    const TRACK_SEC = 1000
    const timeline = chapterSnap.buildTimeline([{ duration: TRACK_SEC, metadata: { path: '/books/b/part0.mp3' } }])
    const chapters = [0, 300, 600].map((start, i) => ({ id: i, title: `Chapter ${i}`, start }))
    const pauses = [
      [299.5, 300.5],
      [599.5, 600.5]
    ]
    const detect = async ({ startSec, durationSec }) => {
      const lines = []
      for (const [s, e] of pauses) {
        if (e - startSec <= 0 || s - startSec >= durationSec) continue
        lines.push(`[silencedetect @ 0x1] silence_start: ${(s - startSec).toFixed(4)}`)
        lines.push(`[silencedetect @ 0x1] silence_end: ${(e - startSec).toFixed(4)} | silence_duration: ${(e - s).toFixed(4)}`)
      }
      return { lines }
    }
    const verifier = {
      verify: async () => [
        { index: 1, speech: chapterbotSpeech.assessSpeech('Chapter 1', 'and that was the end of it.', 'Chapter 1. The rain came down') },
        { index: 2, speech: chapterbotSpeech.assessSpeech('Chapter 2', 'and that was the end of', 'it. Chapter 2. The rain came down') }
      ]
    }

    it('runSnap raises a start its heading opens to high, and leaves the others', async () => {
      const result = await chapterSnapRunner.runSnap({ libraryItemId: 'li-h', timeline, T: TRACK_SEC, chapters, options: { ...chapterSnap.DEFAULT_OPTIONS }, detect, verifiers: [verifier] })
      expect(result.chapters[1]).to.include({ reason: REASONS.INSIDE_PAUSE, confidence: 'high' })
      expect(result.chapters[2]).to.include({ reason: REASONS.INSIDE_PAUSE, confidence: 'medium' })
    })

    it('mergeSpeech does the same with the verdicts of the pipeline speech check', async () => {
      const snap = await chapterSnapRunner.runSnap({ libraryItemId: 'li-h2', timeline, T: TRACK_SEC, chapters, options: { ...chapterSnap.DEFAULT_OPTIONS }, detect })
      expect(snap.chapters.slice(1).map((c) => c.confidence)).to.deep.equal(['medium', 'medium'])
      const verdicts = await verifier.verify()
      const speech = Object.fromEntries(verdicts.map((v) => [String(v.index), { speech: v.speech, confidence: null }]))
      const merged = AutoPipelineManager.prototype.mergeSpeech.call(null, snap, speech)
      expect(merged.chapters[1]).to.include({ confidence: 'high', headingConfirmed: true })
      expect(merged.chapters[2].confidence).to.equal('medium')
      expect(merged.chapters[2]).to.not.have.property('headingConfirmed')
      // a LATE verdict still lowers
      speech['1'] = { speech: { ...speech['1'].speech, late: true }, confidence: 'low' }
      expect(AutoPipelineManager.prototype.mergeSpeech.call(null, snap, speech).chapters[1].confidence).to.equal('low')
    })
  })
})
