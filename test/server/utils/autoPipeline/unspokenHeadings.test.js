const { expect } = require('chai')
const uh = require('../../../../server/utils/autoPipeline/unspokenHeadings')
const plan = require('../../../../server/utils/autoPipeline/chapterPlan')

// Snap chapters shaped like the lab runs (sweep/runs/*.json, proposal.snap.chapters)
const sp = (after, over = {}) => ({ before: 'And I go to sleep. Because sleep takes my hunger away.', after, heading: false, late: false, early: false, heard: null, expected: true, ...over })
const ch = (index, title, pause, after, over = {}) => ({
  index,
  title,
  reason: 'inside-pause',
  confidence: 'high',
  delta: 0,
  pause: pause === null ? null : { start: 100 * index, end: 100 * index + pause, duration: pause },
  speech: index ? sp(after, over.speech) : null,
  ...Object.fromEntries(Object.entries(over).filter(([k]) => k !== 'speech'))
})
const snapOf = (chapters) => ({ complete: true, stats: { failedSegments: 0 }, chapters })

describe('unspokenHeadings', () => {
  describe('titleFamily', () => {
    it('numbered titles share a family, the subtitle dropped', () => {
      expect(uh.titleFamily('Chapter 12')).to.equal('chapter #')
      expect(uh.titleFamily('Chapter Twelve')).to.equal('chapter #')
      expect(uh.titleFamily('Part 3: Koyuki')).to.equal('part #')
      expect(uh.titleFamily('Episode 1 pt 2 - The Sweetest Girl You Ever Met')).to.equal('episode # pt #')
      expect(uh.titleFamily('Interlude 4')).to.equal('interlude #')
      expect(uh.titleFamily('One')).to.equal('#')
      expect(uh.titleFamily('Thursday')).to.equal(null)
      expect(uh.titleFamily('Final Episode')).to.equal(null)
    })
  })

  describe('findUnspokenHeadings / evaluatePolicy', () => {
    // Open Throat: Audible "Chapter N", aligned, every start inside a ~4 s pause, the narrator never reads a heading
    const openThroat = () => [
      ch(0, 'Chapter 1', null, ''),
      ch(1, 'Chapter 2', 4.25, "When I wake up, I hear the last of the day's hikers passing my thicket."),
      ch(2, 'Chapter 3', 4.505, 'When the sun drops below the ridge, I leave the dried up ravine and go to town.'),
      ch(3, 'Chapter 4', 4.809, "The first light means it's time to go and I bring a bone back to my thicket."),
      ch(4, 'Chapter 5', 4.265, 'At dusk I feel alone enough. I chance a growl, but the earth growls louder.'),
      ch(5, 'Chapter 6', 4.125, 'Piss splashes my face and wakes me up. The sharp smell bristles my fur.'),
      ch(6, 'Chapter 25', 4.067, 'Little slaughter sleeps at night and I sleep in the day.', { reason: 'nearest-longest-pause', delta: -0.552 })
    ]

    it('Open Throat: no heading is ever read, the starts sit in the chapter gap: confirmed and applied', () => {
      const result = plan.evaluatePolicy({ source: 'aligned', snap: snapOf(openThroat()) })
      expect(result.failing).to.deep.equal([])
      expect(result.apply).to.equal(true)
      expect(result.headingsUnspoken).to.deep.equal({ confirmed: 6, families: [{ key: 'chapter #', kind: 'title', members: 6, confirmed: 6 }] })
      expect(result.spokenTitles).to.deep.equal([])
    })

    it('a start in a short pause is not confirmed by it (sentence pauses are no chapter gap)', () => {
      const chapters = openThroat()
      chapters[3] = ch(3, 'Chapter 4', 1.3, 'The first light means it is time to go.')
      const result = plan.evaluatePolicy({ source: 'aligned', snap: snapOf(chapters) })
      expect(result.failing).to.deep.equal([{ index: 3, why: ['heading-not-heard'] }])
    })

    it('a start the snap moved more than a little, or not high confidence, is not confirmed', () => {
      let chapters = openThroat()
      chapters[1].delta = -4.8
      chapters[1].reason = 'heading-lookback'
      expect(plan.evaluatePolicy({ source: 'aligned', snap: snapOf(chapters) }).failing).to.deep.equal([{ index: 1, why: ['heading-not-heard'] }])
      chapters = openThroat()
      chapters[2].confidence = 'medium'
      expect(plan.evaluatePolicy({ source: 'aligned', snap: snapOf(chapters) }).failing).to.deep.equal([{ index: 2, why: ['confidence-medium', 'heading-not-heard'] }])
    })

    it('fewer than 80 % of the unheard starts in the chapter gap: none is confirmed', () => {
      const chapters = openThroat()
      chapters[1].delta = -4.8
      chapters[2].confidence = 'medium'
      const result = plan.evaluatePolicy({ source: 'aligned', snap: snapOf(chapters) })
      expect(result.headingsUnspoken).to.equal(null)
      expect(result.failing.map((f) => f.index)).to.deep.equal([1, 2, 3, 4, 5, 6])
    })

    it('when the unheard starts do not consistently sit in the chapter gap, none is confirmed (Wild Dark Shore: the list is off)', () => {
      const chapters = [
        ch(0, 'Chapter 1', null, ''),
        ch(1, 'Chapter 2', 3.824, 'Rowan, I have hated my mother for most of my life.'),
        ch(2, 'Chapter 3', 4.459, 'Fen. She washes in with the storm.'),
        ch(3, 'Chapter 4', 0.774, "I'm not about to let him know that.", { confidence: 'low' }),
        ch(4, 'Chapter 5', 0.955, 'Their eyes are liquid and bottomless.', { reason: 'nearest-longest-pause', confidence: 'medium', delta: 2.095 }),
        ch(5, 'Chapter 6', 2.125, 'All he says he wants to walk with his brother.', { reason: 'heading-lookback', confidence: 'medium', delta: -11.095 }),
        ch(6, 'Chapter 7', 3.052, 'I love my husband. I do.', { reason: 'nearest-longest-pause', delta: -3.714 })
      ]
      const result = plan.evaluatePolicy({ source: 'scanner', snap: snapOf(chapters) })
      expect(result.headingsUnspoken).to.equal(null)
      expect(result.failing.map((f) => f.index)).to.deep.equal([1, 2, 3, 4, 5, 6])
      expect(result.failing.every((f) => f.why.includes('heading-not-heard'))).to.equal(true)
    })

    it('a book whose narrator reads the headings keeps flagging the one start where none was heard', () => {
      const chapters = openThroat().map((c) => (c.index && c.index !== 4 ? { ...c, speech: { ...c.speech, heading: true } } : c))
      const result = plan.evaluatePolicy({ source: 'aligned', snap: snapOf(chapters) })
      expect(result.failing).to.deep.equal([{ index: 4, why: ['heading-not-heard'] }])
      expect(result.headingsUnspoken).to.equal(null)
    })

    it('headings read but heard LATE or EARLY (a drifting list) are no unspoken book', () => {
      const chapters = openThroat().map((c) => (c.index && c.index <= 3 ? { ...c, confidence: 'low', speech: { ...c.speech, late: true } } : c))
      const result = plan.evaluatePolicy({ source: 'aligned', snap: snapOf(chapters) })
      expect(result.headingsUnspoken).to.equal(null)
      expect(result.failing.map((f) => f.index)).to.deep.equal([1, 2, 3, 4, 5, 6])
    })

    it('My Husband: the title is the last thing said before the start ("...my only witness. Thursday."): not confirmed', () => {
      const chapters = openThroat()
      chapters[2].speech.before = 'Also mine, the night, my only witness. Chapter 3.'
      const result = plan.evaluatePolicy({ source: 'aligned', snap: snapOf(chapters) })
      expect(result.failing).to.deep.equal([{ index: 2, why: ['heading-not-heard'] }])
    })

    it("I'm Thinking of Ending Things: the first chapter after the opening credits needs only the floor gap", () => {
      const chapters = [
        ch(0, 'Opening Credits', null, ''),
        ch(1, 'Chapter 1', 2.269, "I'm thinking of ending things. Once this thought arrives, it stays."),
        ch(2, 'Chapter 2', 4.792, "The road is mostly empty. It's quiet around here."),
        ch(3, 'Chapter 3', 4.691, "How are the roads? Not bad, he says. A little slick. Glad it's not snowing."),
        ch(4, 'Chapter 4', 4.963, "I think a lot of what we learn about others isn't what they tell us."),
        ch(5, 'Chapter 5', 4.637, 'Maybe I should simply enjoy this trip, not overthink it.')
      ]
      expect(plan.evaluatePolicy({ source: 'aligned', snap: snapOf(chapters) }).failing).to.deep.equal([])
      // the same 2.3 s pause in the middle of the book is less than half the 4.8 s chapter gap: a scene break, not confirmed
      chapters[3].pause.duration = 2.269
      expect(plan.evaluatePolicy({ source: 'aligned', snap: snapOf(chapters) }).failing).to.deep.equal([{ index: 3, why: ['heading-not-heard'] }])
    })

    it('Listen for the Lie: chapters read their headings, the podcast episodes open with a jingle and are confirmed by the gap', () => {
      const chapters = [
        ch(0, 'Opening Credits', null, ''),
        ch(1, 'Chapter 1', 3.63, 'Chapter 1 Lucy. A podcaster has decided to ruin my life.', { speech: { heading: true, heard: 'Chapter 1' } }),
        ch(2, 'Chapter 2', 3.654, "Chapter 2, Lucy. It's probably unfair.", { speech: { heading: true, heard: 'Chapter 2' } }),
        ch(3, 'Episode 1 pt 1 - The Sweetest Girl You Ever Met', 3.205, 'Listen for the live podcast with Ben Owens. Episode 1.'),
        ch(4, 'Chapter 3', 3.442, 'Chapter 3, Lucy. Nathan, as it turns out.', { speech: { heading: true, heard: 'Chapter 3' } }),
        ch(5, 'Episode 1 pt 2 - The Sweetest Girl You Ever Met', 3.278, 'Listen for the live podcast with Ben Owens.'),
        ch(6, 'Episode 1 pt 3 - The Sweetest Girl You Ever Met', 3.082, 'Listen for the lie podcast with Ben Owens. Episode 1.'),
        ch(7, "Maya's Interview Unedited Segment", 3.347, "Listen for the live podcast with Ben Owens. Maya's interview."),
        ch(8, 'Final Episode', 3.306, 'Listen for the live podcast with Ben Owens. Final episode.')
      ]
      const result = plan.evaluatePolicy({ source: 'aligned', snap: snapOf(chapters) })
      expect(result.failing).to.deep.equal([])
      expect(result.headingsUnspoken.confirmed).to.equal(5)
      expect(result.headingsUnspoken.families.map((f) => `${f.kind}:${f.key}`)).to.deep.equal(['title:episode # pt #', 'opening:listen for the'])
      // the jingle is the same at every start: no title to offer
      expect(result.spokenTitles).to.deep.equal([])
    })

    it('a lone unheard start with an opening shared by fewer than 3 starts stays flagged', () => {
      const chapters = openThroat().map((c) => (c.index && c.index < 5 ? { ...c, speech: { ...c.speech, heading: true } } : c))
      chapters[5].title = 'Final Episode'
      chapters[6].title = 'Bonus'
      const result = plan.evaluatePolicy({ source: 'aligned', snap: snapOf(chapters) })
      expect(result.failing.map((f) => f.index)).to.deep.equal([5, 6])
    })

    it('Ripe: a dictionary word read in place of "Chapter N" is offered as the title; "6. Noun." is that word misheard, not Chapter 6', () => {
      const chapters = [
        ch(0, 'Chapter 1', null, ''),
        ch(1, 'Chapter 2', 3.624, 'Exocarp. Noun. 1. The outermost layer of a ripened ovary or fruit.'),
        ch(2, 'Chapter 3', 4.301, 'Black hole. Noun. 1. A region of space having a gravitational field.'),
        ch(3, 'Chapter 4', 4.178, 'Mother, noun, one, a woman in relation to her child or children.'),
        ch(4, 'Chapter 5', 4.177, 'Work. Noun. One. Activity involving mental or physical effort.'),
        ch(5, 'Chapter 6', 4.159, 'ergosphere noun one Apostulated region around a black hole.'),
        ch(6, 'Chapter 16', 4.264, '6. Noun. 1. Chiefly with Referee.', { speech: { heard: 'Chapter 6' } })
      ]
      const result = plan.evaluatePolicy({ source: 'aligned', snap: snapOf(chapters) })
      expect(result.failing).to.deep.equal([])
      expect(result.apply).to.equal(true)
      expect(result.spokenTitles).to.deep.equal([
        { index: 1, title: 'Exocarp' },
        { index: 2, title: 'Black hole' },
        { index: 3, title: 'Mother' },
        { index: 4, title: 'Work' },
        { index: 5, title: 'Ergosphere' }
      ])
    })

    it('another heading heard at a start outside a spoken pattern is still evidence of a wrong start', () => {
      const chapters = openThroat()
      chapters[3].speech.heard = 'Chapter 9'
      const result = plan.evaluatePolicy({ source: 'aligned', snap: snapOf(chapters) })
      expect(result.failing).to.deep.equal([{ index: 3, why: ['heading-not-heard', 'heard-other-heading'] }])
    })

    it('POV names read as the heading are offered when they come back (Wild Dark Shore: "Rowan." "Fen." "Dominic,")', () => {
      const pattern = uh.spokenPattern([
        { index: 1, after: 'Rowan, I have hated my mother for most of my life.' },
        { index: 2, after: 'Fen. She washes in with the storm.' },
        { index: 3, after: "Dominic, you're not meant to have favorites." },
        { index: 4, after: 'Dominic. I brought my children to the island.' },
        { index: 5, after: 'Rowan. The seeds are in the vault.' },
        { index: 6, after: 'Fen. The seals are back.' }
      ])
      expect(pattern.kind).to.equal('repeated-lead')
      expect([...pattern.leads.values()]).to.deep.equal(['Rowan', 'Fen', 'Dominic', 'Dominic', 'Rowan', 'Fen'])
      // prose openings are no pattern
      expect(
        uh.spokenPattern([
          { index: 1, after: 'He had keys. He was not scheduled to be here.' },
          { index: 2, after: 'The body was found in the closet.' },
          { index: 3, after: 'Some of the rooms were vandalized, I heard.' }
        ])
      ).to.equal(null)
    })

    it('front and back matter and starts that heard their heading are left alone', () => {
      const chapters = openThroat()
      chapters.push(ch(7, 'End Credits', 2.3, 'This has been an Audible production.', { speech: { expected: false } }))
      const result = plan.evaluatePolicy({ source: 'aligned', snap: snapOf(chapters) })
      expect(result.failing).to.deep.equal([])
      expect(result.headingsUnspoken.confirmed).to.equal(6)
    })

    it('a near source still never applies', () => {
      const result = plan.evaluatePolicy({ source: 'near', snap: snapOf(openThroat()) })
      expect(result.failing).to.deep.equal([])
      expect(result.apply).to.equal(false)
      expect(result.blockers).to.deep.equal(['source-near'])
    })
  })
})
