const { expect } = require('chai')

const plan = require('../../../../server/utils/autoPipeline/chapterPlan')

const ch = (rows) => rows.map(([title, start, end]) => ({ title, start, end }))

/** audnexus-style response */
function audible({ starts, runtimeMs, intro = 0, outro = 0, isAccurate = true }) {
  const chapters = starts.map((s, i) => ({
    title: `Chapter ${i + 1}`,
    startOffsetMs: s,
    startOffsetSec: Math.floor(s / 1000),
    lengthMs: (i + 1 < starts.length ? starts[i + 1] : runtimeMs) - s
  }))
  return { asin: 'B0TEST0001', chapters, runtimeLengthMs: runtimeMs, runtimeLengthSec: Math.floor(runtimeMs / 1000), brandIntroDurationMs: intro, brandOutroDurationMs: outro, isAccurate }
}

describe('autoPipeline chapterPlan', () => {
  describe('classifyChapters', () => {
    const scanner = ch([
      ['part0', 0, 1000],
      ['part1', 1000, 2000]
    ])

    it('none, scanner, pipeline and user', () => {
      expect(plan.classifyChapters([], scanner)).to.equal('none')
      expect(plan.classifyChapters(null, scanner)).to.equal('none')
      expect(
        plan.classifyChapters(
          ch([
            ['part0', 0, 1000.0004],
            ['part1', 1000.0004, 2000]
          ]),
          scanner
        )
      ).to.equal('scanner')
      const edited = ch([
        ['Opening', 0, 1000],
        ['part1', 1000, 2000]
      ])
      expect(plan.classifyChapters(edited, scanner)).to.equal('user')
      expect(plan.classifyChapters(edited, scanner, plan.chaptersHash(edited))).to.equal('pipeline')
      // a start moved by more than 1 ms is an edit
      expect(
        plan.classifyChapters(
          ch([
            ['part0', 0, 1000.01],
            ['part1', 1000.01, 2000]
          ]),
          scanner
        )
      ).to.equal('user')
    })
  })

  describe('clearlyBad', () => {
    it('flags one chapter for a long book, out of range, overlapping, not increasing and very long chapters', () => {
      expect(plan.clearlyBad(ch([['Book', 0, 7200]]), 7200)).to.equal('one-chapter')
      expect(plan.clearlyBad(ch([['Book', 0, 1200]]), 1200)).to.equal(null)
      expect(
        plan.clearlyBad(
          ch([
            ['a', 0, 100],
            ['b', 100, 9000]
          ]),
          8000
        )
      ).to.equal('outside-book')
      expect(
        plan.clearlyBad(
          ch([
            ['a', 0, 500],
            ['b', 400, 1000]
          ]),
          1000
        )
      ).to.equal('overlapping')
      expect(
        plan.clearlyBad(
          ch([
            ['a', 0, 500],
            ['b', 500, 600],
            ['c', 500, 1000]
          ]),
          1000
        )
      ).to.equal('not-increasing')
      expect(
        plan.clearlyBad(
          ch([
            ['a', 0, 10000],
            ['b', 10000, 20000]
          ]),
          20000
        )
      ).to.equal('chapters-too-long')
      expect(
        plan.clearlyBad(
          ch([
            ['a', 0, 3000],
            ['b', 3000, 6000]
          ]),
          6000
        )
      ).to.equal(null)
    })
  })

  describe('removeBranding', () => {
    it('ports the client: shifts by the intro, placeholders inside it, drops an outro-only last chapter', () => {
      const data = audible({ starts: [0, 1500, 600000, 1200000], runtimeMs: 1205000, intro: 2000, outro: 5000 })
      const out = plan.removeBranding(data)
      expect(out.chapters.map((c) => c.startOffsetMs)).to.deep.equal([0, 1000, 598000])
      expect(out.runtimeLengthMs).to.equal(1198000)
      expect(out.runtimeLengthSec).to.equal(1198)
      // input untouched
      expect(data.chapters).to.have.length(4)
    })

    it('keeps the milliseconds of the debranded starts (Peck & Peck: Audible minus 3.970 s)', () => {
      const out = plan.removeBranding(audible({ starts: [0, 46694, 73118], runtimeMs: 200000, intro: 3970, outro: 4945 }))
      expect(out.chapters.map((c) => c.startOffsetMs)).to.deep.equal([0, 42724, 69148])
      expect(plan.audibleToChapters(out, 191).map((c) => c.start)).to.deep.equal([0, 42.724, 69.148])
    })
  })

  describe('pickAudibleSource', () => {
    const T = 3600

    it('aligned within max(3 s, 0.05 %), titles and times from Audible, ends at the next start', () => {
      const src = plan.pickAudibleSource(audible({ starts: [0, 1200500, 2400000], runtimeMs: 3601000 }), T)
      expect(src).to.include({ result: 'aligned', variant: 'raw', diffSec: 1, isAccurate: true })
      expect(src.chapters).to.deep.equal(
        ch([
          ['Chapter 1', 0, 1200.5],
          ['Chapter 2', 1200.5, 2400],
          ['Chapter 3', 2400, 3600]
        ])
      )
    })

    it('picks the debranded variant when it fits the audio better', () => {
      const data = audible({ starts: [0, 1202000, 2402000], runtimeMs: 3606000, intro: 2000, outro: 4000 })
      const src = plan.pickAudibleSource(data, T)
      expect(src).to.include({ result: 'aligned', variant: 'debranded', diffSec: 0 })
      expect(src.chapters.map((c) => c.start)).to.deep.equal([0, 1200, 2400])
      // the raw variant wins when the audio still has the branding
      expect(plan.pickAudibleSource(data, 3606).variant).to.equal('raw')
    })

    it('near within 30 s or when Audible says the times are not accurate; mismatch beyond 30 s', () => {
      expect(plan.pickAudibleSource(audible({ starts: [0, 1200000], runtimeMs: 3620000 }), T).result).to.equal('near')
      expect(plan.pickAudibleSource(audible({ starts: [0, 1200000], runtimeMs: 3600000, isAccurate: false }), T).result).to.equal('near')
      expect(plan.pickAudibleSource(audible({ starts: [0, 1200000], runtimeMs: 3700000 }), T).result).to.equal('mismatch')
      expect(plan.pickAudibleSource(audible({ starts: [0, 1200000], runtimeMs: 3700000, isAccurate: false }), T).result).to.equal('mismatch')
      // 0.05 % of a 30 h book is 54 s: still aligned at 40 s
      expect(plan.pickAudibleSource(audible({ starts: [0, 1200000], runtimeMs: 108040000 }), 108000).result).to.equal('aligned')
    })

    it('none without data', () => {
      expect(plan.pickAudibleSource(null, T).result).to.equal('none')
      expect(plan.pickAudibleSource({ chapters: [] }, T).result).to.equal('none')
    })

    it('drops chapters past the end and starts that do not increase', () => {
      const data = audible({ starts: [0, 1000000, 1000000, 3700000], runtimeMs: 3601000 })
      expect(plan.pickAudibleSource(data, T).chapters.map((c) => c.start)).to.deep.equal([0, 1000])
    })
  })

  describe('audioFingerprint', () => {
    it('depends on ino, size and duration, not on order; excluded files do not count', () => {
      const a = { ino: '1', duration: 100, metadata: { size: 10 } }
      const b = { ino: '2', duration: 200, metadata: { size: 20 } }
      expect(plan.audioFingerprint([a, b])).to.equal(plan.audioFingerprint([b, a]))
      expect(plan.audioFingerprint([a, b])).to.not.equal(plan.audioFingerprint([a, { ...b, metadata: { size: 21 } }]))
      expect(plan.audioFingerprint([a])).to.equal(plan.audioFingerprint([a, { ...b, exclude: true }]))
    })
  })

  describe('evaluatePolicy', () => {
    const speech = (over = {}) => ({ heading: true, late: false, early: false, heard: null, expected: true, ...over })
    const snap = (chapters, over = {}) => ({
      complete: true,
      stats: { failedSegments: 0 },
      chapters: chapters.map((c, i) => ({ index: i, reason: 'nearest-longest-pause', confidence: 'high', speech: i ? speech() : null, ...c })),
      ...over
    })

    it('applies only when every chapter after the first is high confidence and heard right', () => {
      expect(plan.evaluatePolicy({ source: 'aligned', snap: snap([{}, {}, {}]) })).to.deep.equal({ apply: true, blockers: [], failing: [], headingsUnspoken: null, headingsByNumber: null, spokenTitles: [] })
      expect(plan.evaluatePolicy({ source: 'scanner', snap: snap([{}, {}]) }).apply).to.equal(true)
    })

    it('a near source, an incomplete snap or extra blockers never apply', () => {
      expect(plan.evaluatePolicy({ source: 'near', snap: snap([{}, {}]) })).to.deep.include({ apply: false, blockers: ['source-near'] })
      expect(plan.evaluatePolicy({ source: 'aligned', snap: snap([{}, {}], { complete: false }) }).blockers).to.include('snap-incomplete')
      expect(plan.evaluatePolicy({ source: 'aligned', snap: snap([{}, {}], { stats: { failedSegments: 1 } }) }).blockers).to.include('analysis-failed')
      expect(plan.evaluatePolicy({ source: 'aligned', snap: snap([{}, {}]), extra: ['user-edited'] }).apply).to.equal(false)
    })

    it('lists the failing reasons per chapter', () => {
      const result = plan.evaluatePolicy({
        source: 'aligned',
        snap: snap([{}, { confidence: 'medium' }, { speech: null }, { speech: speech({ late: true, heading: false }), confidence: 'low' }, { speech: speech({ early: true }) }, { speech: speech({ heading: false }) }, { speech: speech({ heading: false, expected: false }) }, { speech: speech({ heading: false, heard: 'Chapter 9' }) }, { reason: 'not-analysed', speech: null }])
      })
      expect(result.apply).to.equal(false)
      const why = Object.fromEntries(result.failing.map((f) => [f.index, f.why]))
      expect(why[1]).to.deep.equal(['confidence-medium'])
      expect(why[2]).to.deep.equal(['no-speech-check'])
      expect(why[3]).to.deep.equal(['confidence-low', 'late', 'heading-not-heard'])
      expect(why[4]).to.deep.equal(['early'])
      expect(why[5]).to.deep.equal(['heading-not-heard'])
      expect(why[6]).to.equal(undefined) // front matter: no heading expected
      expect(why[7]).to.deep.equal(['heading-not-heard', 'heard-other-heading'])
      expect(why[8]).to.deep.equal(['not-analysed', 'no-speech-check'])
      expect(plan.summarizeFailing(result)).to.equal('1 medium confidence, 2 not speech checked, 1 low confidence, 1 LATE, 3 heading not heard, 1 EARLY, 1 other heading heard, 1 not analysed')
    })

    it('with placeholder titles a heading heard at most starts means only the titles differ', () => {
      // Black Ice: Audible numbers from the prologue, the narrator from chapter 1
      const shifted = (n, over = {}) =>
        snap(
          Array.from({ length: n }, (_, i) => ({ title: `Chapter ${i + 1}`, ...(i ? { speech: speech({ heading: false, heard: `Chapter ${i}` }) } : {}) })),
          over
        )
      const result = plan.evaluatePolicy({ source: 'aligned', snap: shifted(5) })
      expect(result).to.deep.equal({ apply: false, blockers: ['titles-differ'], failing: [], headingsUnspoken: null, headingsByNumber: null, spokenTitles: [] })
      expect(plan.summarizeFailing(result)).to.equal('the titles differ from the spoken headings (the starts line up; use the heard titles)')

      // a chapter where nothing was heard still needs a look
      const oneSilent = shifted(5)
      oneSilent.chapters[4].speech = speech({ heading: false })
      expect(plan.evaluatePolicy({ source: 'aligned', snap: oneSilent }).failing).to.deep.equal([{ index: 4, why: ['heading-not-heard'] }])

      // real titles: another heading is still evidence of a wrong start
      const named = shifted(5)
      named.chapters.forEach((c, i) => (c.title = `The ${i}`))
      expect(plan.evaluatePolicy({ source: 'aligned', snap: named }).failing).to.have.length(4)
      expect(plan.hasPlaceholderTitles([{ title: 'Chapter 1' }, { title: 'Chapter 2' }, { title: 'Prologue' }])).to.equal(false)
    })

    it('placeholder titles the narrator reads as they are: nothing differs (Circe, Conversations with Friends)', () => {
      // Circe: "Chapter 2".."Chapter 27" heard at their own starts; "After 12." at chapter 12 (heading true, heard null)
      const own = (n) => snap(Array.from({ length: n }, (_, i) => ({ title: `Chapter ${i + 1}`, ...(i ? { speech: speech({ heard: i === 3 ? null : `Chapter ${i + 1}` }) } : {}) })))
      expect(plan.placeholderTitlesDiffer(own(6).chapters)).to.equal(false)
      expect(plan.evaluatePolicy({ source: 'aligned', snap: own(6) })).to.deep.equal({ apply: true, blockers: [], failing: [], headingsUnspoken: null, headingsByNumber: null, spokenTitles: [] })
      // Conversations with Friends: "Part 2 Chapter 18" heard at "Chapter 18" (the heading is the title's)
      const part = own(6)
      part.chapters[4].speech = speech({ heard: 'Part 2' })
      expect(plan.evaluatePolicy({ source: 'aligned', snap: part }).apply).to.equal(true)
      // one start hears another chapter's heading while the others hear their own: that start is flagged, not the list
      const one = own(6)
      one.chapters[2].speech = speech({ heading: false, heard: 'Chapter 5' })
      expect(plan.evaluatePolicy({ source: 'aligned', snap: one })).to.deep.include({ blockers: [], failing: [{ index: 2, why: ['heading-not-heard', 'heard-other-heading'] }] })
      // The Girls in the Cabin: the credits titled "Chapter 65" at the end (no heading heard) is not a titles problem
      const girls = own(6)
      girls.chapters[5].speech = speech({ heading: false })
      expect(plan.evaluatePolicy({ source: 'aligned', snap: girls })).to.deep.include({ blockers: [], failing: [{ index: 5, why: ['heading-not-heard'] }] })
    })

    describe('back matter confirmed by its closing credits (speech.credits)', () => {
      const credits = (over = {}) => speech({ heading: false, expected: false, credits: true, ...over })
      const book = (last) => snap([{ title: 'Opening Credits' }, { title: 'Chapter 1' }, { title: 'Chapter 2' }, { title: 'End Credits', ...last }])

      it('Heartless Sky: an End Credits start placed from the headings around it (medium) opens with "This has been..."', () => {
        const result = plan.evaluatePolicy({ source: 'aligned', snap: book({ reason: 'aligned-to-headings', confidence: 'medium', speech: credits() }) })
        expect(result).to.deep.equal({ apply: true, blockers: [], failing: [], headingsUnspoken: null, headingsByNumber: null, spokenTitles: [], creditsConfirmed: 1 })
      })

      it('The Island of Sea Women / a pauseless start: low or no confidence too (nothing is said between it and the credits)', () => {
        expect(plan.evaluatePolicy({ source: 'aligned', snap: book({ confidence: 'low', speech: credits() }) })).to.include({ apply: true, creditsConfirmed: 1 })
        expect(plan.evaluatePolicy({ source: 'aligned', snap: book({ reason: 'no-pause-in-window', confidence: 'none', speech: credits() }) })).to.include({ apply: true, creditsConfirmed: 1 })
      })

      it('nothing heard (Orbital), LATE or EARLY, or an expected heading: still to review', () => {
        const why = (last) => plan.evaluatePolicy({ source: 'aligned', snap: book({ confidence: 'medium', ...last }) }).failing.map((f) => f.why)
        expect(why({ speech: speech({ heading: false, expected: false }) })).to.deep.equal([['confidence-medium']])
        expect(why({ speech: credits({ late: true }) })).to.deep.equal([['confidence-medium', 'late']])
        expect(why({ speech: credits({ early: true }) })).to.deep.equal([['confidence-medium', 'early']])
        // a chapter heading title is never back matter, whatever its speech says
        expect(why({ title: 'Chapter 3', speech: credits({ expected: true }) })).to.deep.equal([['confidence-medium', 'heading-not-heard']])
      })

      it('a near source still goes to review (near lists stay a spot check)', () => {
        const result = plan.evaluatePolicy({ source: 'near', snap: book({ reason: 'aligned-to-headings', confidence: 'medium', speech: credits() }) })
        expect(result).to.deep.include({ apply: false, blockers: ['source-near'], failing: [] })
      })
    })
  })

  describe('a part and a chapter that share one start (findPartStarts)', () => {
    const speech = (after, over = {}) => ({ heading: false, late: false, early: false, heard: null, expected: true, before: 'The end of the last chapter.', after, ...over })
    const heard = (after, over = {}) => speech(after, { heading: true, ...over })
    const snap = (rows) => ({
      complete: true,
      stats: { failedSegments: 0 },
      chapters: rows.map(([title, start, s], i) => ({ index: i, title, proposedStart: start, reason: 'inside-pause', confidence: 'high', speech: i ? s : null }))
    })
    const policy = (rows) => plan.evaluatePolicy({ source: 'aligned', snap: snap(rows) })
    const copy = (rows) => rows.map((r) => [...r])

    it('confirms a part title whose part has no audio of its own (Queen of Shadows, The Green Mile)', () => {
      const queen = [
        ['Opening Credits', 0],
        ['Part One: Lady of Shadows', 12.47, speech('Chapter 1 There was a thing waiting in the darkness. It was ancient and cruel and...', { heard: 'Chapter 1' })],
        ['Chapter One', 12.666, heard('Chapter 1 There was a thing waiting in the darkness It was ancient and cruel and', { heard: 'Chapter 1' })],
        ['Chapter Two', 208.061, heard('Chapter 2 Aylin Ash River Galathenius, Air of Fire', { heard: 'Chapter 2' })]
      ]
      expect([...plan.findPartStarts(snap(queen).chapters)]).to.deep.equal([[1, 'part-shares-start']])
      expect(policy(queen)).to.deep.include({ apply: true, failing: [], partStarts: [{ index: 1, why: 'part-shares-start' }] })

      // The Green Mile: "Part One" is 9 s without speech before "Chapter 1"
      const mile = [
        ['Foreword', 0],
        ['Part One', 639.868, speech('Chapter 1', { heard: 'Chapter 1' })],
        ['Chapter 1', 648.65, heard('Chapter 1 This happened in 1932, when the state', { heard: 'Chapter 1' })],
        ['Chapter 2', 1265.021, heard('Chapter 2 1932 was the year of John Coffey.', { heard: 'Chapter 2' })]
      ]
      expect(policy(mile).failing).to.deep.equal([])
    })

    it('never confirms a part start that cuts a sentence, sits away from the chapter or names another chapter', () => {
      const rows = (partAfter, nextTitle = 'Chapter 1', nextStart = 7845.521, nextSpeech = heard('Chapter 1 The nursing home where I am', { heard: 'Chapter 1' })) => [
        ['Chapter 8', 0],
        ['Part Two', 7839.522, speech(partAfter, { heard: 'Chapter 1' })],
        [nextTitle, nextStart, nextSpeech],
        ['Chapter 2', 8114.606, heard('Chapter 2 The mouse came back', { heard: 'Chapter 2' })]
      ]
      // The Green Mile's "Part Two" starts inside "John Coffey | was the last."
      expect(policy(rows('was the last. Chapter 1. The nursing home where I am')).failing).to.deep.equal([{ index: 1, why: ['heading-not-heard', 'heard-other-heading'] }])
      expect(policy(rows('Chapter 1. The nursing home where I am')).failing).to.deep.equal([])
      // the next start is not within the clip
      expect(policy(rows('Chapter 1. The nursing home', 'Chapter 1', 7839.522 + 30)).failing.map((f) => f.index)).to.deep.equal([1])
      // the next title is another chapter, or its own heading is not heard
      expect(policy(rows('Chapter 1. The nursing home', 'Chapter 5', 7845.521, heard('Chapter 5 The nursing home', { heard: 'Chapter 5' }))).failing.map((f) => f.index)).to.deep.equal([1])
      expect(policy(rows('Chapter 1. The nursing home', 'Chapter 1', 7845.521, speech('The nursing home where I am'))).failing.map((f) => f.index)).to.deep.equal([1, 2])
    })

    it('confirms parts the narrator calls chapters, every one with its own number (All the Light We Cannot See)', () => {
      const light = [
        ['Opening Credits', 0],
        ['Part Zero', 94.815, speech('Chapter 0. 7 August 1944.', { heard: 'Chapter 0' })],
        ['Chapter 1', 106.775, heard('At dusk they pour from the sky.')],
        ['Part One', 1549.937, speech('Chapter 1. 1934.', { heard: 'Chapter 1' })],
        ['Chapter 9', 1555.071, heard('Museum National Distoir Natural')],
        ['Part Two', 10419.961, speech('Chapter 2. 8 August 1944. Sammalo.', { heard: 'Chapter 2' })],
        ['Chapter 32', 10425.001, heard('Samalo. Doors soar away from their frames.')]
      ]
      expect([...plan.findPartStarts(snap(light).chapters)]).to.deep.equal([
        [1, 'part-read-as-chapter'],
        [3, 'part-read-as-chapter'],
        [5, 'part-read-as-chapter']
      ])
      expect(policy(light).failing).to.deep.equal([])
      // one part heard with another number: the parts are not read as chapters
      const off = copy(light)
      off[5][2] = speech('Chapter 7. 8 August 1944. Sammalo.', { heard: 'Chapter 7' })
      expect(plan.findPartStarts(snap(off).chapters).size).to.equal(0)
      // a single part heard as "Chapter 0" is not enough
      expect(plan.findPartStarts(snap(light.slice(0, 3)).chapters).size).to.equal(0)
    })

    it('confirms a part heading at a chapter start when the list has no entry for the part (This Summer Will Be Different)', () => {
      const summer = [
        ['This Summer Will Be Different', 0],
        ['Chapter Ten', 8227.901, heard('10. Now. Felix is crouched in front of the fridge', { heard: 'Chapter 10' })],
        ['Chapter Eleven', 8869.505, speech("Part 2. Everything that's worth having is some trouble. L.M. Montgomery. Anne of Avonlea.", { heard: 'Part 2' })],
        ['Chapter Twelve', 9565.591, heard('12. Summer. Four years ago.', { heard: 'Chapter 12' })],
        ['Chapter Thirty Six', 32754.026, heard('36. Now. October.', { heard: 'Chapter 36' })],
        ['Chapter Thirty Seven', 32840.984, speech("Part 3. I don't want sunbursts and marble halls. I just want you. L.M. Montgomery.", { heard: 'Part 3' })],
        ['Chapter Thirty Eight', 33003.769, heard('38. Now. December.', { heard: 'Chapter 38' })]
      ]
      expect(policy(summer)).to.deep.include({
        apply: true,
        failing: [],
        partStarts: [
          { index: 2, why: 'part-heading-at-start' },
          { index: 5, why: 'part-heading-at-start' }
        ]
      })

      // the start before it is not confirmed
      const prev = copy(summer)
      prev[1][2] = speech('Felix is crouched in front of the fridge')
      expect(policy(prev).failing.map((f) => f.index)).to.deep.equal([1, 2])
      // the list has an entry for that part: the chapter start is not the part's
      const listed = copy(summer)
      listed[0][0] = 'Part 2'
      expect(policy(listed).failing.map((f) => f.index)).to.include(2)
      // the parts heard at chapter starts are out of order
      const order = copy(summer)
      order[5][2] = speech("Part 1. I don't want sunbursts and marble halls.", { heard: 'Part 1' })
      expect(policy(order).failing.map((f) => f.index)).to.deep.equal([2, 5])
      // words before the part heading
      const words = copy(summer)
      words[2][2] = speech("and then. Part 2. Everything that's worth having is some trouble.", { heard: 'Part 2' })
      expect(policy(words).failing.map((f) => f.index)).to.deep.equal([2])
      // a LATE start never
      const late = copy(summer)
      late[2][2] = speech("Part 2. Everything that's worth having is some trouble.", { late: true })
      expect(policy(late).failing.map((f) => f.index)).to.include(2)
    })
  })

  describe('spotCheck', () => {
    const near = { kind: 'near', diffSec: 8.683, variant: 'debranded' }
    const passed = { apply: false, blockers: ['source-near'], failing: [] }

    it('a near Audible list that passed every check waits for a spot check (Half His Age, The Silent Companions)', () => {
      expect(plan.spotCheck(near, passed)).to.deep.equal({ why: 'source-near', diffSec: 8.683, variant: 'debranded' })
      expect(plan.spotCheck({ kind: 'near', diffSec: 22.67 }, passed)).to.deep.equal({ why: 'source-near', diffSec: 22.67, variant: null })
    })

    it('from a real evaluation of a near list with every start confirmed', () => {
      const speech = { heading: true, late: false, early: false, heard: null, expected: true }
      const snap = { complete: true, stats: { failedSegments: 0 }, chapters: [0, 1, 2].map((i) => ({ index: i, reason: 'nearest-longest-pause', confidence: 'high', speech: i ? speech : null })) }
      expect(plan.spotCheck(near, plan.evaluatePolicy({ source: 'near', snap }))).to.include({ why: 'source-near' })
    })

    it('not with a flagged chapter (Grim Tidings, Orbital: medium confidence), another blocker or another source', () => {
      expect(plan.spotCheck(near, { ...passed, failing: [{ index: 36, why: ['confidence-medium'] }] })).to.equal(null)
      expect(plan.spotCheck(near, { ...passed, blockers: ['user-edited', 'source-near'] })).to.equal(null)
      expect(plan.spotCheck(near, { ...passed, blockers: ['source-near', 'snap-incomplete'] })).to.equal(null)
      expect(plan.spotCheck(near, { ...passed, blockers: ['source-near', 'speech-check-unavailable'] })).to.equal(null)
      expect(plan.spotCheck({ kind: 'aligned', diffSec: 0.4 }, { apply: false, blockers: ['titles-differ'], failing: [] })).to.equal(null)
      expect(plan.spotCheck({ kind: 'scanner' }, { apply: false, blockers: [], failing: [{ index: 1, why: ['late'] }] })).to.equal(null)
      expect(plan.spotCheck(near, { apply: true, blockers: [], failing: [] })).to.equal(null)
      expect(plan.spotCheck(null, passed)).to.equal(null)
      expect(plan.spotCheck(near, null)).to.equal(null)
    })
  })

  describe('titles from the speech (retitleFromSpeech, applyRetitle)', () => {
    const speech = (over = {}) => ({ heading: false, late: false, early: false, heard: null, expected: true, before: '', after: '', ...over })
    /**
     * Peck & Peck in small: credits and front matter counted as "Chapter 1" and "Chapter 2", the narrator reads "One."
     * from Audible's "Chapter 3", then end credits and a bonus interview.
     */
    function peck({ chapters = 12, silent = [], heardOver = {} } = {}) {
      const rows = []
      for (let i = 0; i < chapters; i++) {
        const n = i - 1
        let s = null
        if (i === 1) s = speech({ after: 'Peck to Pierce to Kiss' })
        else if (i > 1 && i < chapters - 2) s = speech(silent.includes(i) ? { after: 'After lunch, Howard went down.' } : { heard: `Chapter ${n}`, after: `${n}. I have been called a thief.` })
        else if (i === chapters - 2) s = speech({ before: 'I rest my case.', after: 'Peck and Peck' })
        else if (i === chapters - 1) s = speech({ before: 'Peck and Peck, a novel, is available in print from Scribner.', after: 'And now an exclusive interview between the author and a friend.' })
        if (heardOver[i]) s = { ...s, ...heardOver[i] }
        rows.push({ index: i, title: `Chapter ${i + 1}`, proposedStart: i === 0 ? 0 : i === 1 ? 42.7 : 69 + (i - 2) * 600, confidence: 'high', reason: 'inside-pause', speech: s })
      }
      return rows
    }
    const T = 69 + 12 * 600

    it('renumbers by the offset, names the credits, front and back matter', () => {
      const result = plan.retitleFromSpeech(peck(), T)
      expect(result.offset).to.equal(2)
      const to = Object.fromEntries(result.rows.map((r) => [r.index, [r.to, r.confident, r.why]]))
      expect(to[0]).to.deep.equal(['Opening Credits', true, 'front-matter'])
      expect(to[1]).to.deep.equal(['Front Matter', true, 'front-matter'])
      expect(to[2]).to.deep.equal(['Chapter 1', true, 'heard'])
      expect(to[9]).to.deep.equal(['Chapter 8', true, 'heard'])
      expect(to[10]).to.deep.equal(['End Credits', true, 'back-matter'])
      expect(to[11]).to.deep.equal(['Bonus Material', true, 'back-matter'])
    })

    it('a start with no number heard between two on the offset is renumbered but its start stays unconfirmed', () => {
      const { snap, retitle } = plan.applyRetitle({ complete: true, stats: {}, chapters: peck({ silent: [5] }), proposedChapters: peck({ silent: [5] }).map((c) => ({ title: c.title, start: c.proposedStart, end: 0 })) }, T)
      expect(retitle.rows.find((r) => r.index === 5)).to.include({ to: 'Chapter 4', confident: true, why: 'renumbered' })
      expect(snap.proposedChapters.map((c) => c.title).slice(0, 4)).to.deep.equal(['Opening Credits', 'Front Matter', 'Chapter 1', 'Chapter 2'])
      const ev = plan.evaluatePolicy({ source: 'aligned', snap })
      expect(ev.blockers).to.deep.equal([])
      expect(ev.failing).to.deep.equal([{ index: 5, why: ['heading-not-heard'] }])
    })

    it('every start confirmed: applies without review', () => {
      const chapters = peck()
      const { snap } = plan.applyRetitle({ complete: true, stats: {}, chapters, proposedChapters: chapters.map((c) => ({ title: c.title, start: c.proposedStart, end: 0 })) }, T)
      expect(plan.evaluatePolicy({ source: 'aligned', snap })).to.deep.equal({ apply: true, blockers: [], failing: [], headingsUnspoken: null, headingsByNumber: null, spokenTitles: [] })
    })

    it('a heard number off the offset and unrecognised back matter are suggestions for review only', () => {
      // 24 chapters: 19 of the 20 heard numbers on the offset is enough (90 %)
      const chapters = peck({ chapters: 24, heardOver: { 6: { heard: 'Chapter 9', after: '9. Later.' }, 22: { after: 'The rain came back.', before: '' }, 23: { before: '', after: 'And then she left.' } } })
      const { snap, retitle, suggested } = plan.applyRetitle({ complete: true, stats: {}, chapters, proposedChapters: chapters.map((c) => ({ title: c.title, start: c.proposedStart, end: 0 })) }, 69 + 24 * 600)
      expect(retitle.offset).to.equal(2)
      expect(retitle.rows.find((r) => r.index === 6)).to.include({ to: 'Chapter 9', confident: false, why: 'heard-disagrees' })
      expect(retitle.rows.find((r) => r.index === 22)).to.include({ to: 'Chapter 21', confident: false, why: 'renumbered-edge' })
      // not confident: the chapter keeps its title, the review gets the suggestion
      expect(snap.proposedChapters[6].title).to.equal('Chapter 7')
      expect(suggested[6].title).to.equal('Chapter 9')
      const why = Object.fromEntries(plan.evaluatePolicy({ source: 'aligned', snap }).failing.map((f) => [f.index, f.why]))
      expect(why[6]).to.deep.equal(['heading-not-heard', 'heard-other-heading', 'title-unconfirmed'])
      expect(why[22]).to.deep.equal(['heading-not-heard', 'title-unconfirmed'])
      expect(why[23]).to.deep.equal(['heading-not-heard', 'title-unconfirmed'])
      // one heard number in eight off the offset is too many
      const eight = peck({ heardOver: { 6: { heard: 'Chapter 9', after: '9. Later.' } } })
      expect(plan.retitleFromSpeech(eight, T)).to.equal(null)
    })

    it('a long untitled first section may be a prologue: suggestion only', () => {
      const chapters = peck()
      chapters[1].proposedStart = 400
      expect(plan.retitleFromSpeech(chapters, T).rows.find((r) => r.index === 0)).to.include({ to: 'Prologue', confident: false })
    })

    it('nothing to do: real titles, titles that match the speech, too few or disagreeing numbers', () => {
      // titles that the speech never names
      const named = peck().map((c, i) => ({ ...c, title: ['Rain', 'Wind', 'Snow', 'Hail', 'Fog', 'Sun', 'Ice', 'Mud', 'Dust', 'Ash', 'Salt', 'Smoke'][i] }))
      expect(plan.retitleFromSpeech(named, T)).to.equal(null)
      // the narrator's numbers match the positions
      const matching = peck().map((c, i) => ({ ...c, speech: i > 0 ? speech({ heading: true, heard: `Chapter ${i + 1}` }) : null }))
      expect(plan.retitleFromSpeech(matching, T)).to.equal(null)
      // only two numbers heard
      const few = peck().map((c, i) => ({ ...c, speech: i === 3 || i === 4 ? c.speech : speech() }))
      expect(plan.retitleFromSpeech(few, T)).to.equal(null)
      // numbers all over the place
      const mixed = peck().map((c, i) => ({ ...c, speech: i > 1 ? speech({ heard: `Chapter ${(i * 7) % 5}` }) : c.speech }))
      expect(plan.retitleFromSpeech(mixed, T)).to.equal(null)
      // LATE or EARLY heard numbers do not count
      expect(
        plan.retitleFromSpeech(
          peck().map((c) => ({ ...c, speech: c.speech && { ...c.speech, late: true } })),
          T
        )
      ).to.equal(null)
    })

    it('named titles shifted either way are put back where they are heard', () => {
      const names = ['Opening Credits', 'The Storm', 'Harbor Lights', 'Black Water', 'The Long Night', 'Ashes', 'Low Tide', 'Ironclad', 'The Verdict', 'End Credits']
      const real = names.map((title, i) => ({ index: i, title, proposedStart: i * 600, confidence: 'high', reason: 'inside-pause', speech: i ? speech({ before: 'and so it went.', after: `${title}. The rain fell.` }) : null }))
      for (const shift of [1, -1, 2]) {
        // the list's titles moved by `shift` positions; the speech still says the real ones
        const list = real.map((c, i) => ({ ...c, title: names[i - shift] ?? `Chapter ${i + 1}` }))
        const r = plan.retitleFromSpeech(list, 6000)
        expect(r.offset, `shift ${shift}`).to.equal(-shift)
        for (const row of r.rows.filter((x) => x.confident && x.why === 'heard')) expect(row.to).to.equal(names[row.index])
      }
      // one position behind: the first chapter (never speech checked) follows the second; the last title fell off the
      // end of the list, so the last chapter keeps its title unconfirmed
      const behind = plan.retitleFromSpeech(
        real.map((c, i) => ({ ...c, title: names[i - 1] ?? 'Chapter 1' })),
        6000
      )
      expect(behind.rows.find((r) => r.index === 0)).to.include({ to: 'Opening Credits', confident: true, why: 'renumbered' })
      expect(behind.rows.find((r) => r.index === 9)).to.include({ to: 'The Verdict', confident: false })
      // the real list: nothing to shift
      expect(plan.retitleFromSpeech(real, 6000)).to.equal(null)
    })

    it('front matter titles shifted onto short unspoken sections are taken (The Last Flight one behind)', () => {
      const real = ['Opening Credits', 'Dedication', 'Epigraph', 'Prologue', ...Array.from({ length: 8 }, (_, i) => `${i + 1}. Claire`)]
      const chapters = real.map((title, i) => ({
        index: i,
        title: i ? real[i - 1] : 'Track 1',
        proposedStart: i < 4 ? i * 20 : 80 + (i - 4) * 900,
        speech: i === 0 ? null : speech(i < 3 ? { before: 'and so.', after: 'Tell me about despair, yours.' } : { before: 'and so.', after: `${i === 3 ? 'Prologue' : `${i - 3}. Clare`}. It rained.`, heard: i === 3 ? 'Prologue' : `Chapter ${i - 3}` })
      }))
      const r = plan.retitleFromSpeech(chapters, 80 + 8 * 900)
      expect(r.offset).to.equal(-1)
      const to = Object.fromEntries(r.rows.map((x) => [x.index, [x.to, x.confident]]))
      expect(to[0]).to.deep.equal(['Opening Credits', true])
      expect(to[1]).to.deep.equal(['Dedication', true])
      expect(to[2]).to.deep.equal(['Epigraph', true])
      expect(to[3]).to.deep.equal(['Prologue', true])
      // the last title fell off the list: the heard heading is only a suggestion
      expect(to[11]).to.deep.equal(['Chapter 8', false])
    })

    it('front matter read out as its name before the first start on the offset (The Faithful Executioner: "Preface.")', () => {
      // Audible: "Opening Credits", "Chapter 1" (the preface), "Chapter 2" (where the narrator says "1. The Apprentice")
      const chapters = peck()
      chapters[1].speech = speech({ before: 'by Oliver Potzsch, read by Grover Gardner.', after: 'Preface. Every useful person is respectable.' })
      chapters[1].title = 'Chapter 2'
      chapters[2].proposedStart = 900
      const r = plan.retitleFromSpeech(chapters, T)
      expect(r.rows.find((x) => x.index === 1)).to.include({ to: 'Preface', confident: true, why: 'front-matter' })
      const { snap } = plan.applyRetitle({ complete: true, stats: {}, chapters, proposedChapters: chapters.map((c) => ({ title: c.title, start: c.proposedStart, end: 0 })) }, T)
      expect(plan.evaluatePolicy({ source: 'aligned', snap }).failing.map((f) => f.index)).to.not.include(1)
      // prose that mentions a preface further in is not its name
      chapters[1].speech = speech({ after: 'He had read the whole preface twice before he slept.' })
      expect(plan.retitleFromSpeech(chapters, T).rows.find((x) => x.index === 1)).to.not.include({ to: 'Preface' })
    })

    it('a start right after a heard prologue and before the first start on the offset takes the shifted title (The Calamity Club)', () => {
      // Opening Credits, dedication, "prologue, Birdie, September 1933", then "Welcome to the Lafayette County Orphan
      // Asylum..." (Chapter 1, its heading not heard), then "Chapter 2." and on: the list numbers are 3 ahead
      const titles = Array.from({ length: 12 }, (_, i) => `Chapter ${i + 1}`)
      const after = (i) => (i === 1 ? 'To my gorgeous, brilliant mama.' : i === 2 ? 'Prologue, Birdie, September 1933.' : i === 3 ? 'Welcome to the Lafayette County Orphan Asylum for Girls.' : `Chapter ${i - 2}. Every morning.`)
      const chapters = titles.map((title, i) => ({
        index: i,
        title,
        proposedStart: [0, 20, 29, 750][i] ?? 750 + (i - 3) * 800,
        confidence: 'high',
        speech: i ? speech({ before: 'and so.', after: after(i), heard: i === 2 ? 'Prologue' : i > 3 ? `Chapter ${i - 2}` : null }) : null
      }))
      const r = plan.retitleFromSpeech(chapters, 750 + 9 * 800)
      expect(r.offset).to.equal(3)
      const row = (i) => r.rows.find((x) => x.index === i)
      expect(row(2)).to.include({ to: 'Prologue', confident: true })
      expect(row(3)).to.include({ to: 'Chapter 1', confident: true, why: 'renumbered' })
      // the title is the numbering's, the start is still unconfirmed (no heading heard there)
      const { snap } = plan.applyRetitle({ complete: true, stats: {}, chapters, proposedChapters: chapters.map((c) => ({ title: c.title, start: c.proposedStart, end: 0 })) }, 750 + 9 * 800)
      expect(plan.evaluatePolicy({ source: 'aligned', snap }).failing.find((f) => f.index === 3)).to.deep.equal({ index: 3, why: ['heading-not-heard'] })
      // a part heading before it says nothing about the numbering: stays a suggestion
      const part = chapters.map((c) => ({ ...c, speech: c.speech && { ...c.speech } }))
      part[2].speech = speech({ before: 'and so.', after: 'Part 1. Birdie.', heard: 'Part 1' })
      expect(plan.retitleFromSpeech(part, 750 + 9 * 800).rows.find((x) => x.index === 3)).to.include({ confident: false })
      // no named heading before it: stays a suggestion
      const noPrologue = chapters.map((c) => ({ ...c, speech: c.speech && { ...c.speech } }))
      noPrologue[2].speech = speech({ before: 'and so.', after: 'She ran down to the river.' })
      expect(plan.retitleFromSpeech(noPrologue, 750 + 9 * 800).rows.find((x) => x.index === 3)).to.include({ confident: false, why: 'renumbered-edge' })
    })

    it('back matter after the last start on the offset: "About the author.", "Dear reader," (One Last Rainy Day)', () => {
      const chapters = peck({ chapters: 13 })
      chapters[12].speech = speech({ before: 'All rights reserved.', after: 'about the author. Catherine Stockett was born and raised in Jackson.' })
      expect(plan.retitleFromSpeech(chapters, T + 600).rows.find((r) => r.index === 12)).to.include({ to: 'About the Author', confident: true, why: 'back-matter' })
      chapters[12].speech = speech({ before: 'All rights reserved.', after: 'Dear reader, hey you, was that ending a little out there?' })
      expect(plan.retitleFromSpeech(chapters, T + 600).rows.find((r) => r.index === 12)).to.include({ to: "Author's Note", confident: true })
      // "dear reader" inside prose is not the letter
      chapters[12].speech = speech({ before: 'and so.', after: 'She smiled. Oh, my dear reader, if only you knew.' })
      expect(plan.retitleFromSpeech(chapters, T + 600).rows.find((r) => r.index === 12)).to.include({ confident: false })
    })

    describe('closing credits of an unshifted placeholder list (closingMatterFromSpeech)', () => {
      // The Girls in the Cabin: "Chapter 1".."Chapter 65", each heading read as the title, the last one the credits
      const girls = (lastAfter, over = {}) =>
        Array.from({ length: 8 }, (_, i) => ({
          index: i,
          title: `Chapter ${i + 1}`,
          proposedStart: i * 600,
          confidence: 'high',
          reason: 'inside-pause',
          speech: i === 0 ? null : i < 7 ? speech({ heading: true, heard: `Chapter ${i + 1}`, before: 'and so.', after: `Chapter ${i + 1}. Kayla.` }) : speech({ before: 'Ten years later.', after: lastAfter, ...over })
        }))
      const policy = (chapters) => {
        const { snap } = plan.applyRetitle({ complete: true, stats: {}, chapters, proposedChapters: chapters.map((c) => ({ title: c.title, start: c.proposedStart, end: 0 })) }, 4800)
        return { snap, ev: plan.evaluatePolicy({ source: 'aligned', snap }) }
      }

      it('"We hope you have enjoyed this brilliant audio production" at "Chapter 8": End Credits, the book applies', () => {
        const chapters = girls('We hope you have enjoyed this brilliant audio production. Performance Copyright 2025.')
        expect(plan.retitleFromSpeech(chapters, 4800)).to.equal(null)
        expect(plan.closingMatterFromSpeech(chapters)).to.deep.equal({ offset: 0, rows: [{ index: 7, from: 'Chapter 8', to: 'End Credits', confident: true, why: 'back-matter' }] })
        const { snap, ev } = policy(chapters)
        expect(snap.proposedChapters[7].title).to.equal('End Credits')
        expect(ev).to.include({ apply: true })
      })

      it('the notice on training AI, an author\'s note and the credits before it, from the end back', () => {
        const chapters = girls('The publisher of this audiobook does not authorize the use or reproduction of any part of this audiobook.')
        chapters[6].speech = speech({ before: 'Thank you for listening.', after: "Author's note. As I was writing this book, a curious fact caught my eye." })
        chapters[5].speech = speech({ before: 'I look straight ahead.', after: "We hope you've enjoyed this Spiegel and Grau production of The Calamity Club." })
        expect(plan.closingMatterFromSpeech(chapters).rows.map((r) => r.to)).to.deep.equal(['End Credits', "Author's Note", 'Additional Information'])
      })

      it('nothing: a real last chapter, a heading heard, credits begun earlier, credits in prose, real titles', () => {
        expect(plan.closingMatterFromSpeech(girls('She closed the door and walked down to the lake.'))).to.equal(null)
        expect(plan.closingMatterFromSpeech(girls('Chapter 8. We hope you have enjoyed this audio production.', { heard: 'Chapter 8' }))).to.equal(null)
        // the credits began before the start (it is late inside them)
        expect(plan.closingMatterFromSpeech(girls('Written by Donna Tartt. Read by David Pittu.', { before: 'This has been a Hachette Audio production of' }))).to.equal(null)
        // an opener in the last line of the story is not the credits
        expect(plan.closingMatterFromSpeech(girls('That was my night off. I sat there listening to the radio.'))).to.equal(null)
        // a back matter word further into the prose
        expect(plan.closingMatterFromSpeech(girls('She laughed and said the interview was over.'))).to.equal(null)
        const named = girls('We hope you have enjoyed this brilliant audio production.').map((c, i) => ({ ...c, title: `The ${i}` }))
        expect(plan.closingMatterFromSpeech(named)).to.equal(null)
        // a LATE start is not listened to where it should be
        expect(plan.closingMatterFromSpeech(girls('We hope you have enjoyed this brilliant audio production.', { late: true }))).to.equal(null)
      })
    })

    it('bare number titles ("1".."N") are placeholders too', () => {
      const bare = peck().map((c, i) => ({ ...c, title: String(i + 1) }))
      expect(plan.hasPlaceholderTitles(bare)).to.equal(true)
      expect(plan.retitleFromSpeech(bare, T).offset).to.equal(2)
      expect(plan.placeholderNumber('Chapter 03')).to.equal(3)
      expect(plan.placeholderNumber('Chapter 3: The Rain')).to.equal(null)
    })

    it('recheck targets: starts in a pause with no heading heard, listened to again from the previous sentence', () => {
      const s = (over) => speech({ before: 'I was not having sex at all.', ...over })
      const chapters = [
        { index: 0, proposedStart: 0, speech: null },
        { index: 1, proposedStart: 100, pause: { start: 98, end: 101.5 }, speech: s() },
        { index: 2, proposedStart: 200, pause: { start: 198, end: 201.5 }, speech: s({ heading: true }) },
        { index: 3, proposedStart: 300, pause: { start: 298, end: 301.5 }, speech: s({ heard: 'Chapter 9' }) },
        { index: 4, proposedStart: 400, pause: { start: 390, end: 400.3 }, speech: s() },
        { index: 5, proposedStart: 500, pause: { start: 498, end: 501.5 }, speech: s({ late: true }) },
        { index: 6, proposedStart: 600, pause: { start: 598, end: 601.5 }, speech: s({ expected: false }) },
        { index: 7, proposedStart: 700, pause: { start: 698, end: 701.5 }, speech: s({ recheckAt: 695.5 }) },
        { index: 8, proposedStart: 800, speech: s() },
        { index: 9, proposedStart: 900, pause: { start: 898, end: 901.5 }, speech: s({ before: 'Silence.' }) },
        { index: 10, proposedStart: 1000, pause: { start: 998, end: 1001.5 }, speech: s(), retitle: { why: 'back-matter' } }
      ]
      // index 4: a 10 s pause leaves no room for the heading in the clip
      expect(plan.recheckTargets({ chapters })).to.deep.equal([{ index: 1, at: 95.5 }])
      const first = speech({ after: 'Poetry is problematic.' })
      expect(plan.acceptRecheck(first, speech({ heading: true, heard: 'Chapter 83', after: '83. Poetry' }), 101.2)).to.include({ heading: true, heard: 'Chapter 83', recheckAt: 101.2 })
      expect(plan.acceptRecheck(first, speech({ after: 'Poetry' }), 101.2)).to.include({ after: 'Poetry is problematic.', recheckAt: 101.2 })
      expect(plan.acceptRecheck(first, speech({ heading: true, early: true }), 101.2)).to.include({ after: 'Poetry is problematic.', recheckAt: 101.2 })
      expect(plan.acceptRecheck(first, null, 101.2)).to.include({ recheckAt: 101.2 })
    })
  })

  it('chaptersEqual compares titles and times within 1 ms', () => {
    const a = ch([
      ['A', 0, 10],
      ['B', 10, 20]
    ])
    expect(
      plan.chaptersEqual(
        a,
        ch([
          ['A', 0, 10.0005],
          ['B', 10.0005, 20]
        ])
      )
    ).to.equal(true)
    expect(
      plan.chaptersEqual(
        a,
        ch([
          ['A', 0, 10],
          ['C', 10, 20]
        ])
      )
    ).to.equal(false)
    expect(
      plan.chaptersEqual(
        a,
        ch([
          ['A', 0, 10.01],
          ['B', 10.01, 20]
        ])
      )
    ).to.equal(false)
    expect(plan.chaptersEqual(a, a.slice(0, 1))).to.equal(false)
  })
  describe('chapterGroups / coarserThanEdition', () => {
    it('counts a part title or a narrator label read just before a chapter once', () => {
      // The Calamity Club's Audible list: "Part 1" 749, "Meg" 796, "Chapter 1" 798, then "Chapter 2" 1586
      const starts = [0, 20, 28, 749, 796, 798, 1586, 3330, 4500, 4502]
      expect(plan.chapterGroups(starts.map((start) => ({ start })))).to.equal(7) // 0 | 20, 28 | 749 | 796, 798 | 1586 | 3330 | 4500, 4502
      expect(plan.chapterGroups([])).to.equal(0)
      expect(plan.chapterGroups(null)).to.equal(0)
    })

    it('coarse only when the edition marks at least twice as many places', () => {
      expect(plan.coarserThanEdition(4, 50)).to.equal(true) // Red Rising parts
      expect(plan.coarserThanEdition(25, 80)).to.equal(true) // The Night Circus files
      expect(plan.coarserThanEdition(67, 68)).to.equal(false) // The Perfect Marriage
      expect(plan.coarserThanEdition(58, 52)).to.equal(false) // Leviathan Falls (more than the edition)
      expect(plan.coarserThanEdition(0, 10)).to.equal(false)
    })
  })

  describe('ownChapters / noChapterSource (no Audible list fits the audio)', () => {
    // Brain Damage: one m4b, 34382 s, 65 chapters a run checked (pipeline); Audible's US edition is 1063 s shorter
    const T = 34382.123
    const even = (n, prefix = 'Chapter ') => Array.from({ length: n }, (_, i) => ({ title: `${prefix}${i + 1}`, start: (i * T) / n, end: ((i + 1) * T) / n }))
    const brainDamage = even(65)
    const files4 = even(4, 'part') // what the scanner makes of four files (Red Rising: four parts)

    it("the files' or a run's chapters are checked again, as before", () => {
      expect(plan.ownChapters({ kind: 'pipeline', current: brainDamage, scannerChapters: [], T })).to.deep.equal({ chapters: brainDamage, own: 'pipeline' })
      expect(plan.ownChapters({ kind: 'scanner', current: files4, scannerChapters: files4, T })).to.deep.equal({ chapters: files4, own: 'scanner' })
    })

    it("a person's sane chapters are checked (review stays forced by user-edited)", () => {
      // Red Rising forced over hand-edited chapters: was "no chapter source"
      const edited = files4.map((c, i) => ({ ...c, title: `Part ${i + 1}` }))
      expect(plan.ownChapters({ kind: 'user', current: edited, scannerChapters: files4, T })).to.deep.equal({ chapters: edited, own: 'user' })
    })

    it("missing, single or broken current chapters fall back to the files' chapters", () => {
      expect(plan.ownChapters({ kind: 'none', current: [], scannerChapters: files4, T })).to.deep.equal({ chapters: files4, own: 'files' })
      const one = [{ title: 'Book', start: 0, end: T }]
      expect(plan.ownChapters({ kind: 'user', current: one, scannerChapters: files4, T })).to.deep.equal({ chapters: files4, own: 'files' })
      const overlapping = [
        { title: 'a', start: 0, end: 5000 },
        { title: 'b', start: 100, end: T }
      ]
      expect(plan.ownChapters({ kind: 'user', current: overlapping, scannerChapters: files4, T })).to.deep.equal({ chapters: files4, own: 'files' })
      // one pipeline chapter (nothing to check) but chaptered files
      expect(plan.ownChapters({ kind: 'pipeline', current: one, scannerChapters: brainDamage, T })).to.deep.equal({ chapters: brainDamage, own: 'files' })
    })

    it('nothing to check: no chapters, one chapter, or only broken lists', () => {
      const one = [{ title: 'Book', start: 0, end: T }]
      expect(plan.ownChapters({ kind: 'none', current: [], scannerChapters: [], T })).to.equal(null)
      expect(plan.ownChapters({ kind: 'scanner', current: one, scannerChapters: one, T })).to.equal(null)
      expect(plan.ownChapters({ kind: 'pipeline', current: one, scannerChapters: [], T })).to.equal(null)
      // starts the snap cannot take: out of order, past the end of the book
      const notIncreasing = [
        { title: 'a', start: 0, end: 900 },
        { title: 'c', start: 2000, end: 3000 },
        { title: 'b', start: 1000, end: T }
      ]
      const outside = [
        { title: 'a', start: 0, end: 1000 },
        { title: 'b', start: 1000, end: T + 600 }
      ]
      expect(plan.ownChapters({ kind: 'user', current: notIncreasing, scannerChapters: one, T })).to.equal(null)
      expect(plan.ownChapters({ kind: 'none', current: [], scannerChapters: outside, T })).to.equal(null)
      expect(plan.ownChapters({ kind: 'user', current: notIncreasing, scannerChapters: outside, T })).to.equal(null)
    })

    it('long chapters (parts) are checkable, as file chapters already are', () => {
      const parts = [
        { title: 'Part 1', start: 0, end: T / 2 },
        { title: 'Part 2', start: T / 2, end: T }
      ]
      expect(plan.ownChapters({ kind: 'user', current: parts, scannerChapters: [], T })).to.deep.equal({ chapters: parts, own: 'user' })
      expect(plan.ownChapters({ kind: 'none', current: [], scannerChapters: parts, T })).to.deep.equal({ chapters: parts, own: 'files' })
    })

    it("the reason names the other edition and the book's side", () => {
      const source = { kind: 'mismatch', asin: 'B0B62439N9', diffSec: 1063.133, runtimeSec: 33318.99 }
      expect(plan.noChapterSource({ asin: 'B0B62439N9', source, current: [], scannerChapters: [], T })).to.deep.equal({
        why: 'other-edition',
        own: 'none',
        text: "no chapter list fits this edition: Audible's chapters for B0B62439N9 are for another edition (18 min shorter than this audio), and neither the book nor its files have chapters"
      })
      // The Missing Half: Audible 177 s off; seconds below two minutes, longer when Audible's runtime is
      const near = plan.noChapterSource({ asin: 'B0DCZXJFDX', source: { kind: 'mismatch', diffSec: 77.4, runtimeSec: T + 77.4 }, current: [{ title: 'Book', start: 0, end: T }], scannerChapters: [{ title: 'Book', start: 0, end: T }], T })
      expect(near).to.include({ why: 'other-edition', own: 'one-chapter' })
      expect(near.text).to.equal("no chapter list fits this edition: Audible's chapters for B0DCZXJFDX are for another edition (77 s longer than this audio), and the book has only one chapter")
    })

    it('no chapters at Audible, no ASIN, broken own chapters', () => {
      const overlapping = [
        { title: 'a', start: 0, end: 5000 },
        { title: 'b', start: 100, end: T }
      ]
      expect(plan.noChapterSource({ asin: 'B0TEST0001', source: { kind: 'none' }, current: overlapping, scannerChapters: [], T })).to.deep.equal({
        why: 'audible-none',
        own: 'bad',
        text: "no chapter list: Audible has no chapter list for B0TEST0001, and the book's own chapters are unusable (overlapping)"
      })
      expect(plan.noChapterSource({ asin: null, source: null, current: [], scannerChapters: [], T })).to.include({ why: 'no-asin', own: 'none', text: 'no chapter list: the book has no Audible ASIN to look its chapters up with, and neither the book nor its files have chapters' })
    })
  })
})
