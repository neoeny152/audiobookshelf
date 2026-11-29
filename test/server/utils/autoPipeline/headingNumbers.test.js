const { expect } = require('chai')
const hn = require('../../../../server/utils/autoPipeline/headingNumbers')
const plan = require('../../../../server/utils/autoPipeline/chapterPlan')
const speech = require('../../../../server/utils/chapterbotSpeech')

// Snap chapters shaped like the lab runs (sweep/runs/*.json, proposal.snap.chapters); the speech verdict is what
// chapterbotSpeech.assessSpeech gives for the title and the after-clip, as in the pipeline
const ch = (index, title, after, over = {}) => {
  const before = over.before ?? 'And that was the end of it.'
  const a = index ? speech.assessSpeech(title, before, after) : null
  return {
    index,
    title,
    reason: 'inside-pause',
    confidence: 'high',
    delta: 0,
    proposedStart: 100 * index,
    pause: { start: 100 * index - 2, end: 100 * index + 1, duration: 3 },
    speech: index ? { ...a, ...(over.speech || {}) } : null,
    ...Object.fromEntries(Object.entries(over).filter(([k]) => k !== 'speech' && k !== 'before'))
  }
}
const snapOf = (chapters) => ({ complete: true, stats: { failedSegments: 0 }, chapters, proposedChapters: chapters.map((c) => ({ title: c.title, start: c.proposedStart, end: c.proposedStart + 100 })) })
const evaluate = (chapters) => {
  const { snap } = plan.applyRetitle(snapOf(chapters), 100 * chapters.length + 100)
  return { snap, ...plan.evaluatePolicy({ source: 'aligned', snap }) }
}

describe('headingNumbers', () => {
  describe('headingOf / soundAlike', () => {
    it('reads the numbered heading of a title', () => {
      expect(hn.headingOf('Chapter Fifteen')).to.deep.equal({ label: 'Chapter', n: 15 })
      expect(hn.headingOf('Chapter 9: Above')).to.deep.equal({ label: 'Chapter', n: 9 })
      expect(hn.headingOf('Part Thirteen')).to.deep.equal({ label: 'Part', n: 13 })
      expect(hn.headingOf('007')).to.deep.equal({ label: 'Chapter', n: 7 })
      expect(hn.headingOf('Log Entry: Sol 32')).to.equal(null)
      expect(hn.headingOf('Epilogue')).to.equal(null)
    })

    it('numbers read with the same last word sound alike, others do not', () => {
      expect(hn.soundAlike(59, 69)).to.equal(true)
      expect(hn.soundAlike(34, 24)).to.equal(true)
      expect(hn.soundAlike(15, 18)).to.equal(true)
      expect(hn.soundAlike(30, 40)).to.equal(true)
      expect(hn.soundAlike(24, 84)).to.equal(false)
      expect(hn.soundAlike(115, 15)).to.equal(false)
      expect(hn.soundAlike(5, 9)).to.equal(false)
      expect(hn.soundAlike(12, 2)).to.equal(false)
      expect(hn.soundAlike(34, 35)).to.equal(false)
      expect(hn.soundAlike(21, 121)).to.equal(false)
      expect(hn.soundAlike(7, 7)).to.equal(false)
    })
  })

  describe('a stretch of titles off by one (sequenceRetitle)', () => {
    // The Girls Before: Audible lists "Chapter 7: Above" twice and has no "Chapter 25"; the starts are right
    const girlsBefore = () => [
      ch(0, 'Opening Credits', ''),
      ch(1, 'Chapter 5: Above', 'Five. Above. Janie Martin made a practice of disappearing.'),
      ch(2, 'Chapter 6: Below', '6. Below. My fingers are raw. My palms lashed with abrasions.'),
      ch(3, 'Chapter 7: Above', "7. Above. At 8 o'clock, I head out the door."),
      ch(4, 'Chapter 7: Above', '8. Below. I heard a voice, but I hear voices all the time.'),
      ch(5, 'Chapter 8: Below', "9. Above. I leave Emily's with my mind swirling."),
      ch(6, 'Chapter 9: Above', "10. Above. We don't have many options in the area."),
      ch(7, 'Chapter 10: Above', '11. Below. The door opens with a tortured sound.'),
      ch(8, 'Chapter 11: Below', "12. Above. What's down there? Dev asks from above."),
      ch(9, 'Part II: Before/After', 'Part 2. Before. After.'),
      ch(10, 'Chapter 13: Before', '13. Before. Holy shit, says a man.'),
      ch(11, 'Chapter 14: After', '14. After. Devol drags me out of the bunker.')
    ]

    it('The Girls Before: every start of the stretch is confirmed and takes the title of the number heard', () => {
      const result = evaluate(girlsBefore())
      expect(result.failing).to.deep.equal([])
      expect(result.apply).to.equal(true)
      expect(result.snap.chapters.map((c) => c.title).slice(3, 9)).to.deep.equal(['Chapter 7: Above', 'Chapter 8: Below', 'Chapter 9: Above', 'Chapter 10: Above', 'Chapter 11: Below', 'Chapter 12'])
      expect(result.snap.chapters[8].retitle).to.deep.equal({ from: 'Chapter 11: Below', to: 'Chapter 12', confident: true, why: 'heard' })
    })

    it('a nearby title is only taken when its other words are heard too ("Chapter 002 - 00:00:09" is a file name)', () => {
      const chapters = [
        ch(0, 'Chapter 001 - 00:00:09', ''),
        ch(1, 'Chapter 002 - 00:00:09', 'Chapter 1. The party was over.'),
        ch(2, 'Chapter 006 - 00:49:04', '2. After the party, it was dark.'),
        ch(3, 'Chapter 007 - 00:12:00', '3. Having killed the wrong Alan, I left.'),
        ch(4, 'Chapter 008 - 00:10:00', '4. Love. My keepers had often spoke of it.')
      ]
      const rows = hn.sequenceRetitle(chapters)
      expect(rows.map((r) => [r.index, r.to])).to.deep.equal([
        [2, 'Chapter 2'],
        [3, 'Chapter 3']
      ])
    })

    it('a start missing from the list (the heard numbers jump) stays flagged; the starts after it are retitled', () => {
      // chapter 4's start is missing: the list's "Chapter 4" sits at chapter 5's heading, and so on
      const chapters = [
        ch(0, 'Opening Credits', ''),
        ch(1, 'Chapter 1', 'Chapter 1. It began.'),
        ch(2, 'Chapter 2', 'Chapter 2. It went on.'),
        ch(3, 'Chapter 3', 'Chapter 3. It went on.'),
        ch(4, 'Chapter 4', 'Chapter 5. And on.'),
        ch(5, 'Chapter 5', 'Chapter 6. And on.'),
        ch(6, 'Chapter 6', 'Chapter 7. And on.'),
        ch(7, 'Chapter 7', 'Chapter 8. And on.'),
        ch(8, 'Chapter 8', 'Chapter 9. And on.')
      ]
      const result = evaluate(chapters)
      expect(result.failing.map((f) => f.index)).to.include(4)
      expect(result.snap.chapters[5].title).to.equal('Chapter 6')
      expect(result.snap.chapters[4].title).to.equal('Chapter 4')
    })

    it('a heading heard late in the clip ("Hell? Chapter 4.") is not a number heard at the start', () => {
      const chapters = [
        ch(0, 'Opening Credits', ''),
        ch(1, 'Chapter 1', 'Chapter 1. It began.'),
        ch(2, 'Chapter 2', 'Hell? Chapter 3. Before. Tom.'),
        ch(3, 'Chapter 3', 'Chapter 4. It went on.'),
        ch(4, 'Chapter 4', 'Chapter 5. And on.')
      ]
      expect(hn.sequenceRetitle(chapters)).to.deep.equal([])
      expect(evaluate(chapters).failing.map((f) => f.index)).to.include.members([2, 3])
    })
  })

  describe('one number misheard between two starts that heard their own', () => {
    // You Did Nothing Wrong: "18." read at "Chapter Fifteen", between "Chapter Fourteen" and "Chapter Sixteen"
    const ydnw = () => [
      ch(0, 'Opening Credits', ''),
      ch(1, 'Chapter Thirteen', "13. Let's play a game. She whispers."),
      ch(2, 'Chapter Fourteen', '14. She wakes to a hand at her throat.'),
      ch(3, 'Chapter Fifteen', '18. She reaches for the heater and spins the dial to high.'),
      ch(4, '1 Year Ago', 'a year ago. She thinks nothing of him at first.'),
      ch(5, 'Chapter Sixteen', '16. Her eyelids have been peeled open.'),
      ch(6, 'Chapter Seventeen', '17. Sawdust is stuffed down her lungs.'),
      ch(7, 'Chapter Eighteen', '18. She will never leave this house.')
    ]

    it('You Did Nothing Wrong: confirmed, the title stays', () => {
      const result = evaluate(ydnw())
      expect(result.failing).to.deep.equal([])
      expect(result.headingsByNumber).to.deep.equal({ confirmed: 1, why: { 'number-misheard': 1 } })
      expect(result.snap.chapters[3].title).to.equal('Chapter Fifteen')
    })

    it('The Amalfi Curse "24." at "Chapter 34", the start before it heard "33" without a full stop', () => {
      const chapters = [
        ch(0, 'Opening Credits', ''),
        ch(1, 'Chapter 32', '32. Holmes. Friday, April 27, 1821. Holmes hit the wall.'),
        ch(2, 'Chapter 33', '33 Maddy Friday April 27, 1821 Maddy bent forward along the shoreline'),
        ch(3, 'Chapter 34', '24. Haven. Friday. Savina might have been furious with me moments ago.'),
        ch(4, 'Chapter 35', '35. Homes. Friday, April 27, 1821. After a moment.')
      ]
      const result = evaluate(chapters)
      expect(result.failing).to.deep.equal([])
    })

    it('a number that does not sound like the title is not taken for it', () => {
      const chapters = ydnw()
      chapters[3] = ch(3, 'Chapter Fifteen', '4. She reaches for the heater and spins the dial to high.')
      expect(evaluate(chapters).failing).to.deep.equal([{ index: 3, why: ['heading-not-heard', 'heard-other-heading'] }])
    })

    it('not in a pause shorter than a chapter gap (a sentence that opens with a number)', () => {
      const chapters = ydnw()
      chapters[3].pause = { start: 299.5, end: 300.4, duration: 0.9 }
      expect(evaluate(chapters).failing.map((f) => f.index)).to.deep.equal([3])
    })

    it('a neighbour number heard is a second start for that chapter, not a misheard number', () => {
      const chapters = ydnw()
      chapters[3] = ch(3, 'Chapter Fifteen', '16. She reaches for the heater.')
      expect(evaluate(chapters).failing.map((f) => f.index)).to.deep.equal([3])
    })

    it('not when a neighbour did not hear its own heading', () => {
      const chapters = ydnw()
      chapters[5] = ch(5, 'Chapter Sixteen', 'Her eyelids have been peeled open.')
      expect(evaluate(chapters).failing.map((f) => f.index)).to.include(3)
    })

    it('not at a start flagged LATE or EARLY, nor with low confidence', () => {
      const late = ydnw()
      late[3].speech = { ...late[3].speech, late: true, heard: null }
      expect(evaluate(late).failing.map((f) => f.index)).to.deep.equal([3])
      const low = ydnw()
      low[3].confidence = 'low'
      expect(evaluate(low).failing).to.deep.equal([{ index: 3, why: ['confidence-low'] }])
    })
  })

  describe('a heading read before the title', () => {
    // The Housemaid Is Watching: "Part 1. 1. Millie." at "Chapter 1"; the list has no part titles
    const housemaid = () => [
      ch(0, 'Opening Credits', ''),
      ch(1, 'Prologue', 'Prologue. I am going to die.'),
      ch(2, 'Chapter 1', 'Part 1. 1. Millie.'),
      ch(3, 'Chapter 2', '2. Millie. The house is quiet.'),
      ch(4, 'Chapter 58', '58. It is a rare thing that all four of us are gathered.'),
      ch(5, 'Chapter 59', 'Sixty-nine. I am the one who killed.'),
      ch(6, 'Chapter 60', 'Part 3 60'),
      ch(7, 'Chapter 61', '61 Today is moving day.')
    ]

    it('The Housemaid Is Watching: the part heading first, then the chapter number; and 69 misheard for 59 between them', () => {
      const result = evaluate(housemaid())
      expect(result.failing).to.deep.equal([])
      // the two part starts are confirmed by the speech check itself (the chapter heading heard behind the part heading,
      // chapterbotSpeech.assessSpeech), so only the misheard number is left to the numbering
      expect(result.headingsByNumber).to.deep.equal({ confirmed: 1, why: { 'number-misheard': 1 } })
    })

    it('a heading that is a title of the list is not skipped', () => {
      const chapters = housemaid()
      chapters.splice(2, 0, ch(2, 'Part 1', 'Part 1. Before.'))
      chapters.forEach((c, i) => (c.index = i))
      const result = evaluate(chapters)
      expect(result.failing.map((f) => f.index)).to.include(3)
    })

    it('the title has to be heard after the heading', () => {
      const chapters = housemaid()
      chapters[2] = ch(2, 'Chapter 1', 'Part 1. 3. Millie.')
      expect(evaluate(chapters).failing.map((f) => f.index)).to.include(2)
    })
  })

  describe('a family read with another heading word', () => {
    // All the Light We Cannot See: "Part One" ... read "Chapter 1" ...
    const allTheLight = () => [
      ch(0, 'Opening Credits', ''),
      ch(1, 'Part One', 'Chapter 1. 1934.'),
      ch(2, 'Chapter 9', 'Museum National Distoire Naturelle. Marie-Laure is tall.', { speech: { expected: false } }),
      ch(3, 'Part Two', 'Chapter 2. 8 August 1944. Saint-Malo.'),
      ch(4, 'Chapter 32', 'Saint-Malo. Doors soar away from their frames.', { speech: { expected: false } }),
      ch(5, 'Part Three', 'Chapter 3. June 1940. Chateau.'),
      ch(6, 'Chapter 37', 'Chateau. Two days after fleeing Paris.', { speech: { expected: false } })
    ]

    it('All the Light We Cannot See: every part heard its own number: confirmed', () => {
      const result = evaluate(allTheLight())
      expect(result.failing).to.deep.equal([])
      expect(result.headingsByNumber).to.deep.equal({ confirmed: 3, why: { 'heard-as-label': 3 } })
    })

    it('not when a part heard another number', () => {
      const chapters = allTheLight()
      chapters[5] = ch(5, 'Part Three', 'Chapter 4. June 1940. Chateau.')
      expect(evaluate(chapters).failing.map((f) => f.index)).to.deep.equal([1, 3, 5])
    })

    it('not with fewer than NUMBERING_MIN_FAMILY parts', () => {
      const chapters = allTheLight().slice(0, 5)
      expect(evaluate(chapters).failing.map((f) => f.index)).to.deep.equal([1, 3])
    })

    it('not when the heading heard is the title of the start next to it (the start may be off)', () => {
      const chapters = allTheLight()
      chapters[2] = ch(2, 'Chapter 1', 'Museum. Marie-Laure is tall.', { speech: { expected: false } })
      expect(evaluate(chapters).failing.map((f) => f.index)).to.include(1)
    })
  })

  describe('afterHeading', () => {
    it('the speech after the heading that opens it', () => {
      expect(hn.afterHeading('Part 1. 1. Millie.', 'Part 1')).to.equal('1. Millie.')
      expect(hn.afterHeading('Part 3 60', 'Part 3')).to.equal('60')
      expect(hn.afterHeading('Part Two. Chapter Five. Rain.', 'Part 2')).to.equal('Chapter Five. Rain.')
      expect(hn.afterHeading('She said. Part 2. 4.', 'Part 2')).to.equal(null)
    })
  })
})
