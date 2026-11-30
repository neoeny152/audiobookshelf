const { expect } = require('chai')
const sinon = require('sinon')

const Logger = require('../../../server/Logger')
const chapterSnap = require('../../../server/utils/chapterSnap')
const speech = require('../../../server/utils/chapterbotSpeech')
const chapterLocate = require('../../../server/utils/chapterLocate')
const chapterSpeechCheck = require('../../../server/utils/chapterSpeechCheck')
const plan = require('../../../server/utils/autoPipeline/chapterPlan')
const uh = require('../../../server/utils/autoPipeline/unspokenHeadings')

const { fileLabels, assessLabelSpeech, speechAssessor, assessSpeech } = speech

const range = (n, fn) => Array.from({ length: n }, (_, i) => fn(i))
const pad = (n, w) => String(n).padStart(w, '0')

// Titles as the lab library has them (scanner fallback: file names, or a ripper's chapter marks)
const housemaid = range(65, (i) => `The Housemaid - ${pad(i + 1, 2)}`)
const normalPeople = range(19, (i) => `Normal People - ${pad(i + 1, 3)}`)
const nightCircus = range(25, (i) => `The Night Circus ${i + 1}`)
const thisThing = range(4, (i) => `${pad(i + 1, 2)}. This Thing Between Us A Novel`)
const bunny = ['Chapter 001  - 00:00:30', 'Chapter 002  - 00:00:09', 'Chapter 003  - 00:12:09', 'Chapter 004  - 00:02:59', 'Chapter 005  - 00:32:16', 'Chapter 006  - 00:49:04']
const vengeful = range(99, (i) => pad(i + 1, 3))
const boyfriend = ['1 The Boyfriend', '2 Prologue', ...range(64, (i) => `${i + 3} Chapter ${i + 1}`), '67 Epilogue', '68 Closing']
const noneOfThis = ['01 None of This Is True - Opening Credits - Prologue', "02 None of This Is True - Part One - Coming to Netflix in May: Hi! I'm Your Birthday Twin!", '03 None of This Is True - Saturday, 8th June 2019', '04 None of This Is True - Sunday, 9th June 2019', '05 None of This Is True - Monday, 10th June 2019']

describe('file labels', () => {
  describe('fileLabels', () => {
    it('a counter after the book title is a pure label ("The Housemaid - 03", "Normal People - 002", "The Night Circus 3")', () => {
      expect(fileLabels(housemaid, { bookTitle: 'The Housemaid' })).to.deep.equal({ kind: 'named', heads: housemaid.map(() => null) })
      expect(fileLabels(normalPeople, { bookTitle: 'Normal People' }).heads.every((h) => h === null)).to.equal(true)
      expect(fileLabels(nightCircus, { bookTitle: 'The Night Circus' }).heads.every((h) => h === null)).to.equal(true)
      // the book's subtitle punctuated differently: "This Thing Between Us: A Novel"
      expect(fileLabels(thisThing, { bookTitle: 'This Thing Between Us: A Novel' })).to.deep.equal({ kind: 'named', heads: [null, null, null, null] })
      // the titles carry only the start of the book's title
      expect(
        fileLabels(
          range(4, (i) => `Invisible Women ${i + 1}`),
          { bookTitle: 'Invisible Women Data Bias in a World Designed for Men' }
        ).heads
      ).to.deep.equal([null, null, null, null])
    })

    it('a counter with the length after it is a pure label ("Chapter 005 - 00:32:16")', () => {
      expect(fileLabels(bunny, { bookTitle: 'We Love You, Bunny' })).to.deep.equal({ kind: 'timed', heads: bunny.map(() => null) })
    })

    it('a zero-padded counter alone is a pure label ("003"); an unpadded one may be the heading ("3")', () => {
      expect(fileLabels(vengeful, { bookTitle: 'Vengeful (Unabridged)' }).kind).to.equal('numbered')
      const thenSheWasGone = ['Opening Credits', ...range(12, (i) => pad(i + 1, 3))]
      expect(fileLabels(thenSheWasGone, { bookTitle: 'Then She Was Gone' }).heads).to.deep.equal(['Opening Credits', ...range(12, () => null)])
      expect(fileLabels(['1', '2', '3', '4'], { bookTitle: 'X' })).to.equal(null)
    })

    it('a track index before a real title leaves the title to listen for ("4 Chapter 2", "2 Prologue")', () => {
      const r = fileLabels(boyfriend, { bookTitle: 'The Boyfriend' })
      expect(r.kind).to.equal('indexed')
      expect(r.heads.slice(0, 4)).to.deep.equal([null, 'Prologue', 'Chapter 1', 'Chapter 2'])
      expect(r.heads.slice(-2)).to.deep.equal(['Epilogue', 'Closing'])
    })

    it('the book title between the index and the real title is dropped ("02 None of This Is True - Part One - ...")', () => {
      expect(fileLabels(noneOfThis, { bookTitle: 'None of This Is True' }).heads).to.deep.equal(['Opening Credits - Prologue', "Part One - Coming to Netflix in May: Hi! I'm Your Birthday Twin!", 'Saturday, 8th June 2019', 'Sunday, 9th June 2019', 'Monday, 10th June 2019'])
    })

    it('what is left the same in every title is more of the label (author, "(Unabridged)", "/18", "Part")', () => {
      const pure = (titles, bookTitle) => fileLabels(titles, { bookTitle }).heads.every((h) => h === null)
      expect(
        pure(
          range(5, (i) => `${pad(i + 1, 2)} The Silent Companions - Laura Purcell`),
          'The Silent Companions'
        )
      ).to.equal(true)
      expect(
        pure(
          range(5, (i) => `${pad(i + 1, 2)} Vicious (Unabridged)`),
          'Vicious'
        )
      ).to.equal(true)
      expect(
        pure(
          range(18, (i) => `Leviathan Wakes  ${pad(i + 1, 2)}/18`),
          'Leviathan Wakes'
        )
      ).to.equal(true)
      expect(
        pure(
          range(35, (i) => `Caliban's War ${pad(i + 1, 2)}-35`),
          "Caliban's war"
        )
      ).to.equal(true)
      expect(
        pure(
          range(6, (i) => `Demon Copperhead - Part ${i + 1}`),
          'Demon Copperhead'
        )
      ).to.equal(true)
    })

    it('a chapter list is not a list of file labels', () => {
      // Audible's placeholders, real chapter numbers, a numbered list with names (POV), parts with names
      expect(
        fileLabels(
          range(20, (i) => `Chapter ${i + 1}`),
          { bookTitle: 'Peck & Peck' }
        )
      ).to.equal(null)
      expect(fileLabels(['Opening Credits', 'Prologue', ...range(20, (i) => `Chapter ${i + 1}`)], { bookTitle: 'X' })).to.equal(null)
      expect(fileLabels(['1. Claire', '2. Rowan', '3. Claire', '4. Rowan', '5. Claire'], { bookTitle: 'Bury Our Bones' })).to.equal(null)
      expect(fileLabels(['Opening Credits', 'Dedication', 'Prologue', 'Part I: The Family', '1. Spare the Rod, Spoil the Child', '2. A Tale of Two Mommies', '3. According to the Will of God'], { bookTitle: 'Uncultured' })).to.equal(null)
      // a heading word that counts ("Day 1", "Episode 2") is no book title
      expect(
        fileLabels(
          range(10, (i) => `Day ${i + 1}`),
          { bookTitle: 'The Last Flight' }
        )
      ).to.equal(null)
      expect(
        fileLabels(
          range(10, (i) => `Episode ${i + 1}`),
          { bookTitle: 'Listen for the Lie' }
        )
      ).to.equal(null)
      // without the book's title, a title prefix proves nothing
      expect(fileLabels(housemaid)).to.equal(null)
      // too few titles, or a counter that does not run with the list
      expect(fileLabels(['The Housemaid - 01', 'The Housemaid - 02'], { bookTitle: 'The Housemaid' })).to.equal(null)
      expect(
        fileLabels(
          range(10, (i) => `The Housemaid - ${pad(i * 2 + 1, 2)}`),
          { bookTitle: 'The Housemaid' }
        )
      ).to.equal(null)
    })

    it('works on the chapters of a speech check request (sparse, by chapter index)', () => {
      const titles = []
      for (let i = 15; i < 30; i++) titles[i] = housemaid[i]
      const r = fileLabels(titles, { bookTitle: 'The Housemaid' })
      expect(r.heads[15]).to.equal(null)
      expect(r.heads[29]).to.equal(null)
      expect(r.heads[3]).to.equal(undefined)
    })
  })

  describe('assessLabelSpeech / speechAssessor', () => {
    it('any heading heard right at the start of a pure label confirms it', () => {
      expect(assessLabelSpeech('the swimming pool.', 'Chapter 7 August 2018 Sophie comes from an outdoorsy family.')).to.include({ heading: true, heard: 'Chapter 7', expected: true, label: true, late: false, early: false })
      expect(assessLabelSpeech('the end.', 'One. Before we were one.')).to.include({ heading: true, heard: 'Chapter 1' })
      expect(assessLabelSpeech('', 'prologue. If I leave this house, it will be in handcuffs.')).to.include({ heading: true, heard: 'Prologue' })
    })

    it('prose is no heading, and the credits are back matter', () => {
      expect(assessLabelSpeech('', 'January 2011. Marianne answers the door when Connell rings the bell.')).to.include({ heading: false, heard: null, expected: true })
      // the heading word too far in: the start is not at the heading
      expect(assessLabelSpeech('', 'I think I am going to be sick, she said. Chapter 34. Present day.')).to.include({ heading: false, heard: null })
      expect(assessLabelSpeech('', 'You have been listening to The Housemaid, written by Freida McFadden.')).to.include({ heading: false, expected: false })
    })

    it("the book's closing words at a pure label in the list's closing run are back matter, only there", () => {
      const credits = 'This has been The Housemaid, written by Freida McFadden, narrated by Lauryn Allman.'
      expect(assessLabelSpeech('she smiled.', credits, { atEnd: true })).to.include({ heading: false, heard: null, expected: false })
      expect(assessLabelSpeech('she smiled.', credits)).to.include({ expected: true })
      expect(assessLabelSpeech('she smiled.', 'The end.', { atEnd: true })).to.include({ expected: false })
      // the assessor passes the closing run on, to labels and to headings left in a label alike
      const titles = []
      for (let i = 0; i < 12; i++) titles[i] = `The Housemaid - ${String(i + 1).padStart(2, '0')}`
      const a = speechAssessor(titles, { bookTitle: 'The Housemaid' })
      expect(a.head(11)).to.equal(null)
      expect(a.assess(11, 'she smiled.', credits, { atEnd: speech.atListEnd(titles, 11) })).to.include({ expected: false, label: true })
      expect(a.assess(10, 'she smiled.', credits, { atEnd: speech.atListEnd(titles, 10) })).to.include({ expected: true })
    })

    it('a label list listens for the heading left in the title, other lists title by title', () => {
      const a = speechAssessor(boyfriend, { bookTitle: 'The Boyfriend' })
      expect(a.head(3)).to.equal('Chapter 2')
      const v = a.assess(3, 'the end.', 'Chapter 2 So you have to pay two thousand dollars')
      expect(v).to.include({ heading: true, listenedFor: 'Chapter 2' })
      // the index alone would have been read as another chapter's number
      expect(assessSpeech('4 Chapter 2', 'the end.', 'Chapter 2 So you have to pay two thousand dollars').heading).to.equal(false)
      expect(speechAssessor(housemaid, { bookTitle: 'The Housemaid' }).assess(3, 'x', 'Chapter 2 When you live in your car')).to.include({ label: true, heading: true, heard: 'Chapter 2' })
      // not a label list: exactly assessSpeech
      const titles = ['Opening Credits', 'Chapter 1', 'Chapter 2']
      expect(speechAssessor(titles, { bookTitle: 'X' }).assess(2, 'end.', 'Chapter 3. Rain.')).to.deep.equal(assessSpeech('Chapter 2', 'end.', 'Chapter 3. Rain.'))
      expect(speechAssessor(titles, { bookTitle: 'X' }).head(2)).to.equal('Chapter 2')
    })
  })

  describe('createVerifier and createLocator', () => {
    const timeline = chapterSnap.buildTimeline([{ duration: 4000, metadata: { path: '/books/b/book.mp3' } }])
    beforeEach(() => {
      sinon.stub(Logger, 'info')
      sinon.stub(Logger, 'warn')
      sinon.stub(Logger, 'debug')
      chapterLocate._anchorCache.clear()
    })
    afterEach(() => sinon.restore())

    it('the plain check confirms a file label where any heading is heard', async () => {
      const client = {
        mapFiles: sinon.spy((t) => t.map((x) => ({ path: x.path, offset: x.offset, duration: x.duration }))),
        verify: sinon.spy(async ({ starts }) => ({ results: starts.map((start) => ({ start, before: 'the end.', after: start === 100 ? 'Chapter 2 When you live in your car' : 'Nina is at her PTA meeting tonight.' })) }))
      }
      const titles = housemaid.slice(0, 4)
      const verifier = speech.createVerifier({ titles, bookTitle: 'The Housemaid', client })
      const proposals = [100, 200, 300].map((s, k) => ({ index: k + 1, originalStart: s, proposedStart: s, reason: 'inside-pause', confidence: 'high', pause: null }))
      const { verdicts } = await verifier.verify({ proposals, timeline })
      expect(verdicts[0].speech).to.include({ label: true, heading: true, heard: 'Chapter 2' })
      expect(verdicts[1].speech).to.include({ label: true, heading: false, heard: null })
      // without the book's title the list is not recognised: as before
      const plain = await speech.createVerifier({ titles, client }).verify({ proposals, timeline })
      expect(plain.verdicts[0].speech).to.include({ heading: false, heard: 'Chapter 2' }).and.not.have.property('label')
    })

    it('never searches the book title of a label: the opening credits say it (The Night She Disappeared)', async () => {
      // the credits name the book at 52 s; chapter 2's file starts at 60.7 s with "Chapter 1" read at 61 s
      const words = []
      for (let t = 0; t < 400; t += 1) if (!(t >= 50 && t < 56) && !(t >= 60 && t < 63)) words.push([t, t + 0.6, 'filler'])
      words.push([52, 52.3, 'The'], [52.3, 52.6, 'Night'], [52.6, 52.9, 'She'], [52.9, 53.5, 'Disappeared'], [53.5, 53.8, 'by'], [53.8, 54.3, 'Lisa'], [54.3, 54.8, 'Jewell.'])
      words.push([61, 61.4, 'Chapter'], [61.4, 61.9, 'one.'])
      words.sort((a, b) => a[0] - b[0])
      const client = {
        mapFiles: sinon.spy((t) => t.map((x) => ({ path: x.path, offset: x.offset, duration: x.duration }))),
        transcribe: sinon.spy(async ({ ranges }) => ({ results: ranges.map(({ start, length }) => ({ start, length, text: '', words: words.filter((w) => w[0] >= start && w[0] < start + length) })) }))
      }
      const titles = range(5, (i) => `The Night She Disappeared - ${pad(i + 1, 2)}`)
      const proposal = Object.freeze({ index: 1, originalStart: 60.7, proposedStart: 60.7, reason: 'inside-pause', confidence: 'high', pause: null })
      const { verdicts } = await chapterLocate.createLocator({ titles, bookTitle: 'The Night She Disappeared', client, cacheKey: 'labels-1' }).verify({ proposals: [proposal], timeline, signal: null })
      expect(verdicts[0]).to.not.have.property('start')
      expect(verdicts[0].speech).to.include({ label: true, heading: true, heard: 'Chapter 1' })
      // the old behaviour: the title's words found in the credits moved the start 8 s back
      const old = await chapterLocate.createLocator({ titles, client, cacheKey: 'labels-2' }).verify({ proposals: [proposal], timeline, signal: null })
      expect(old.verdicts[0].start).to.be.below(53)
    })

    it('the heading search looks for the heading left in an indexed title ("36 Chapter 34")', async () => {
      const words = []
      for (let t = 0; t < 400; t += 1) if (!(t >= 103 && t < 106)) words.push([t, t + 0.6, 'filler'])
      words.push([103.2, 103.6, 'Chapter'], [103.6, 104.1, '34.'])
      words.sort((a, b) => a[0] - b[0])
      const client = {
        mapFiles: sinon.spy((t) => t.map((x) => ({ path: x.path, offset: x.offset, duration: x.duration }))),
        transcribe: sinon.spy(async ({ ranges }) => ({ results: ranges.map(({ start, length }) => ({ start, length, text: '', words: words.filter((w) => w[0] >= start && w[0] < start + length) })) }))
      }
      const proposal = Object.freeze({ index: 35, originalStart: 100, proposedStart: 100, reason: 'inside-pause', confidence: 'high', pause: null })
      const { verdicts } = await chapterLocate.createLocator({ titles: boyfriend, bookTitle: 'The Boyfriend', client, cacheKey: 'labels-3' }).verify({ proposals: [proposal], timeline, signal: null })
      expect(verdicts[0].headingAt).to.equal(103.2)
      expect(verdicts[0].speech).to.include({ heading: true, listenedFor: 'Chapter 34' })
    })
  })

  describe('validateSpeechChapters', () => {
    it('keeps the label flag of a verdict the chapter editor sends back', () => {
      const [a, b] = chapterSpeechCheck.validateSpeechChapters(
        [
          { index: 1, title: 'The Housemaid - 04', start: 10, speech: { heading: true, heard: 'Chapter 2', label: true, before: '', after: 'Chapter 2' } },
          { index: 2, title: 'Chapter 3', start: 20, speech: { heading: true, label: 'yes', before: '', after: 'Chapter 3' } }
        ],
        100,
        { max: 10, withSpeech: true }
      )
      expect(a.speech).to.include({ label: true, heading: true })
      expect(b.speech).to.not.have.property('label')
    })
  })

  describe('recheckHeadings', () => {
    it('listens again to a pure label as a label', async () => {
      const chapters = [
        { index: 0, title: 'Normal People - 001', proposedStart: 0 },
        { index: 1, title: 'Normal People - 002', proposedStart: 300, pause: { start: 297, end: 300 }, speech: { before: 'and then she left the room.', after: 'Marianne answers the door.', heading: false, late: false, early: false, heard: null, expected: true, label: true } }
      ]
      const speechMap = { 1: { speech: chapters[1].speech, confidence: null } }
      const client = { verify: sinon.spy(async ({ starts }) => ({ results: starts.map((start) => ({ start, before: '', after: 'and then she left the room. Part 2. Marianne answers the door.' })) })) }
      await chapterSpeechCheck.recheckHeadings({ chapters, speech: speechMap, titles: chapters.map((c) => c.title), files: [], client })
      expect(speechMap[1].speech).to.include({ label: true, heading: true, heard: 'Part 2' })
    })
  })

  describe('chapterPlan', () => {
    const lab = (index, title, sp, over = {}) => ({ index, title, proposedStart: index * 1000, originalStart: index * 1000, reason: 'inside-pause', confidence: 'high', delta: 0, pause: { start: index * 1000 - 3.2, end: index * 1000, duration: 3.2 }, speech: index ? { before: 'end of it.', late: false, early: false, ...sp } : null, ...over })
    const heard = (h, after = `${h}. And so it went.`) => ({ after, heading: true, heard: h, expected: true, label: true })
    const none = (after = 'January 2011. Marianne answers the door.') => ({ after, heading: false, heard: null, expected: true, label: true })
    const snapOf = (chapters) => ({ complete: true, stats: { failedSegments: 0 }, chapters, proposedChapters: chapters.map((c) => ({ title: c.title, start: c.proposedStart, end: c.proposedStart + 1000 })) })

    it('names file labels after the headings heard (The Housemaid), with the part and its first chapter', () => {
      const chapters = [
        lab(0, 'The Housemaid - 01', null, { proposedStart: 0, originalStart: 0 }),
        lab(1, 'The Housemaid - 02', heard('Prologue', 'prologue. If I leave this house')),
        lab(2, 'The Housemaid - 03', heard('Part 1', 'Part 1. Three months earlier. Chapter 1. Millie.')),
        lab(3, 'The Housemaid - 04', heard('Chapter 2')),
        lab(4, 'The Housemaid - 05', heard('Chapter 3')),
        lab(5, 'The Housemaid - 06', none('This has been a Macmillan Audio production.'), {})
      ]
      chapters[5].speech.expected = false
      chapters[1].proposedStart = 200
      const r = plan.retitleLabels(chapters, 6000)
      expect(r.kind).to.equal('labels')
      expect(r.rows.map((x) => [x.index, x.to, x.why, x.confident])).to.deep.equal([
        [0, 'Opening Credits', 'front-matter', true],
        [1, 'Prologue', 'heard', true],
        [2, 'Part 1: Chapter 1', 'heard', true],
        [3, 'Chapter 2', 'heard', true],
        [4, 'Chapter 3', 'heard', true],
        [5, 'End Credits', 'back-matter', true]
      ])
      const { snap } = plan.applyRetitle(snapOf(chapters), 6000)
      expect(snap.proposedChapters.map((c) => c.title)).to.deep.equal(['Opening Credits', 'Prologue', 'Part 1: Chapter 1', 'Chapter 2', 'Chapter 3', 'End Credits'])
      const ev = plan.evaluatePolicy({ source: 'scanner', snap })
      expect(ev.failing).to.deep.equal([])
      expect(ev.apply).to.equal(true)
    })

    it('keeps the labels when fewer than half the starts heard a heading (Vengeful), the heard starts are still confirmed', () => {
      const chapters = [lab(0, '001', null), lab(1, '002', none()), lab(2, '003', heard('Chapter 1', '1. Resurrection. Roman numeral 1.')), lab(3, '004', none()), lab(4, '005', none()), lab(5, '006', none())]
      expect(plan.retitleLabels(chapters, 6000)).to.equal(null)
      const ev = plan.evaluatePolicy({ source: 'scanner', snap: snapOf(chapters) })
      // chapter 2 heard a heading; the rest are the label family's chapter gap (3.2 s each)
      expect(ev.failing).to.deep.equal([])
      expect(ev.headingsUnspoken.families[0]).to.include({ key: 'file label', kind: 'label' })
    })

    it('a number off the run the other labels follow is another heading heard (a wrong start)', () => {
      const chapters = [lab(0, 'The Housemaid - 01', null), ...range(6, (k) => lab(k + 1, `The Housemaid - ${pad(k + 2, 2)}`, heard(`Chapter ${k}`)))]
      // "The Housemaid - 05" should be "Chapter 3": "Chapter 4" is heard there
      chapters[4].speech = heard('Chapter 4')
      expect([...plan.labelNumberOutliers(chapters)]).to.deep.equal([4])
      const r = plan.retitleLabels(chapters, 8000)
      expect(r.rows.find((x) => x.index === 4)).to.include({ confident: false, why: 'heard-disagrees' })
      const ev = plan.evaluatePolicy({ source: 'scanner', snap: plan.applyRetitle(snapOf(chapters), 8000).snap })
      expect(ev.failing.find((f) => f.index === 4).why).to.include('heard-other-heading')
      expect(ev.apply).to.equal(false)
    })

    it('heard numbers on no single offset (interludes between the chapters) flag nothing', () => {
      const chapters = [lab(0, 'Chapter 001  - 00:00:30', null), lab(1, 'Chapter 002  - 00:12:09', heard('Chapter 1')), lab(2, 'Chapter 003  - 00:02:59', heard('Chapter 2')), lab(3, 'Chapter 004  - 00:12:00', none('Cupcake. Hi there bunny.')), lab(4, 'Chapter 005  - 00:12:00', heard('Chapter 3')), lab(5, 'Chapter 006  - 00:12:00', heard('Chapter 4'))]
      expect(plan.labelNumberOutliers(chapters).size).to.equal(0)
    })

    it('a placeholder list is still shifted by the spoken numbers (no labels there)', () => {
      const chapters = ['Chapter 1', 'Chapter 2', 'Chapter 3', 'Chapter 4', 'Chapter 5'].map((t, i) => lab(i, t, i ? { after: `${i - 1 || 'Prologue'}. Text.`, heading: false, heard: i === 1 ? 'Prologue' : `Chapter ${i - 1}`, expected: true } : null))
      const r = plan.applyRetitle(snapOf(chapters), 6000).retitle
      expect(r).to.not.equal(null)
      expect(r).to.not.have.property('kind')
    })
  })

  describe('unspokenHeadings: the file label family', () => {
    const lab = (index, title, sp, pause = 4.2, over = {}) => ({ index, title, confidence: 'high', delta: 0, pause: { start: 100 * index, end: 100 * index + pause, duration: pause }, speech: index ? { before: 'end of it.', late: false, early: false, ...sp } : null, ...over })
    const heard = (h) => ({ after: `${h}. Text.`, heading: true, heard: h, expected: true, label: true })
    const none = (after) => ({ after, heading: false, heard: null, expected: true, label: true })

    it('the unheard labels of a narrator who reads the chapter headings are confirmed by the chapter gap (We Love You, Bunny)', () => {
      const chapters = [
        lab(0, 'Chapter 001  - 00:00:30', null),
        lab(1, 'Chapter 002  - 00:12:09', heard('Chapter 1')),
        lab(2, 'Chapter 003  - 00:02:59', none('Cupcake. Hi there bunny. Remember me?')),
        lab(3, 'Chapter 004  - 00:32:16', heard('Chapter 2')),
        lab(4, 'Chapter 005  - 00:06:25', none('Creepy doll! Um... Hi!')),
        lab(5, 'Chapter 006  - 00:32:27', heard('Chapter 3')),
        lab(6, 'Chapter 007  - 00:09:28', none('The Duchess. Hello there, Samantha.')),
        lab(7, 'Chapter 008  - 00:32:27', heard('Chapter 4'))
      ]
      const r = uh.findUnspokenHeadings(chapters)
      expect([...r.confirmed].sort()).to.deep.equal([2, 4, 6])
      expect(r.families[0]).to.include({ key: 'file label', kind: 'label', accepted: true })
    })

    it('labels in the middle of the prose are not confirmed (files split mid-chapter: The Night Circus)', () => {
      const chapters = [lab(0, 'The Night Circus 1', null), ...range(6, (k) => lab(k + 1, `The Night Circus ${k + 2}`, none('and the illusionist takes a bow with a flourish.'), 0.6, { confidence: 'medium', delta: -2.5 }))]
      expect(uh.findUnspokenHeadings(chapters).confirmed.size).to.equal(0)
    })

    it('a numbered title family is unchanged (the label family needs label verdicts)', () => {
      const chapters = [lab(0, 'Chapter 1', null), ...range(4, (k) => lab(k + 1, `Chapter ${k + 2}`, { after: `Chapter ${k + 2}. Text.`, heading: true, heard: `Chapter ${k + 2}`, expected: true }))]
      chapters.push(lab(5, 'Chapter 6', { after: 'And then the rain came down.', heading: false, heard: null, expected: true }))
      // the narrator reads the headings: an unheard one is not left to the gap
      expect(uh.findUnspokenHeadings(chapters).confirmed.size).to.equal(0)
    })
  })
})
