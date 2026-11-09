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

    it('a number read alone in a family that reads no numbers is a word of the chapter, not a heading (All the Light We Cannot See: "4. Rue Vauborel" at "Chapter 33")', () => {
      const chapters = openThroat()
      chapters[3] = ch(3, 'Chapter 4', 4.809, '4. Roo Voboro Marylore curls into a ball beneath her bed.', { speech: { heard: 'Chapter 4' } })
      chapters[3].title = 'Chapter 33'
      const result = plan.evaluatePolicy({ source: 'aligned', snap: snapOf(chapters) })
      expect(result.failing).to.deep.equal([])
    })

    it('...but not a number read with a heading word, nor more of them than STRAY_MAX_SHARE of the family', () => {
      const spoken = openThroat()
      spoken[3] = ch(3, 'Chapter 33', 4.809, 'Chapter 4. Marylore curls into a ball beneath her bed.', { speech: { heard: 'Chapter 4' } })
      expect(plan.evaluatePolicy({ source: 'aligned', snap: snapOf(spoken) }).failing).to.deep.equal([{ index: 3, why: ['heading-not-heard', 'heard-other-heading'] }])
      const many = openThroat()
      many[2] = ch(2, 'Chapter 3', 4.505, '9. When the sun drops below the ridge.', { speech: { heard: 'Chapter 9' } })
      many[3] = ch(3, 'Chapter 4', 4.809, '12. The first light means it is time to go.', { speech: { heard: 'Chapter 12' } })
      expect(plan.evaluatePolicy({ source: 'aligned', snap: snapOf(many) }).failing.map((f) => f.index)).to.include.members([2, 3])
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
    describe('the source list off by the same amount at every start (familyOffset)', () => {
      // All the Light We Cannot See: Audible "Chapter N", every start 1.9 s into the speech after a ~5.1 s chapter gap;
      // the snap moves most of them -2.13 s onto the gap (heading-lookback), the rest already sat in it (inside-pause).
      // The narrator reads the book's own section names ("The Girl", "Bombs away") and never "Chapter N"
      const allTheLight = () => [
        ch(0, 'Opening Credits', null, ''),
        ch(1, 'Chapter 1', 3.174, 'At dusk they pour from the sky. They blow across the ramparts.'),
        ch(2, 'Chapter 2', 5.208, 'They crossed the channel at midnight. There are twelve and they are named.'),
        ch(3, 'Chapter 3', 5.212, 'The Girl In a corner of the city, inside a tall narrow house.', { reason: 'heading-lookback', delta: -2.141 }),
        ch(4, 'Chapter 4', 5.146, 'The Boy Five Streets to the North A white-haired 18-year-old German.', { reason: 'heading-lookback', delta: -2.133 }),
        ch(5, 'Chapter 5', 5.202, 'Sammalo. Up and down the lanes, the last unevacuated towns people wake.'),
        ch(6, 'Chapter 6', 5.18, 'Number 4. Roo Vobarell Marie Lour Le Blanc stands alone in her bedroom.', { reason: 'heading-lookback', delta: -2.143 }),
        ch(7, 'Chapter 7', 5.121, 'Cellar Beneath the lobby of the Hotel of Bees, a cellar.', { reason: 'heading-lookback', delta: -2.133 }),
        ch(8, 'Chapter 8', 5.141, 'Bombs away. 17. 18. 19. 20.', { reason: 'heading-lookback', delta: -2.116 }),
        ch(9, 'Chapter 9', 5.22, 'Silverine Werner Fenig grows up 300 miles northeast of Paris.', { reason: 'heading-lookback', delta: -2.136 })
      ]

      it('All the Light We Cannot See: the moves are the list offset, the starts sit in the chapter gap: confirmed', () => {
        expect(uh.familyOffset(allTheLight().slice(1))).to.be.closeTo(-2.1345, 1e-9)
        const result = plan.evaluatePolicy({ source: 'aligned', snap: snapOf(allTheLight()) })
        expect(result.failing).to.deep.equal([])
        expect(result.headingsUnspoken.confirmed).to.equal(9)
        const { families } = uh.findUnspokenHeadings(allTheLight())
        expect(families.find((f) => f.key === 'chapter #')).to.include({ accepted: true, confirmed: 9, offset: -2.134 })
      })

      it('moves that scatter are the list being off at those starts, not an offset: not confirmed', () => {
        const chapters = allTheLight()
        const scatter = [-2.141, 3.2, -4.6, 2.9, -2.5, 4.1]
        ;[3, 4, 6, 7, 8, 9].forEach((i, k) => (chapters[i].delta = scatter[k]))
        expect(uh.familyOffset(chapters.slice(1))).to.equal(null)
        const result = plan.evaluatePolicy({ source: 'aligned', snap: snapOf(chapters) })
        expect(result.headingsUnspoken).to.equal(null)
        expect(result.failing.map((f) => f.index)).to.deep.equal([1, 2, 3, 4, 5, 6, 7, 8, 9])
      })

      it('a start moved away from the offset is measured from it: not confirmed, the others are', () => {
        const chapters = allTheLight()
        chapters[8].delta = -6.2
        const result = plan.evaluatePolicy({ source: 'aligned', snap: snapOf(chapters) })
        expect(result.failing).to.deep.equal([{ index: 8, why: ['heading-not-heard'] }])
      })

      it('a start moved inside the pause its source start already lay in is not off (I Who Have Never Known Men "Part 3")', () => {
        // Parts 1..7 never read out; Part 3's Audible start 6108.216 is in the 6105.909-6110.922 gap, the snap put it at 6110.672
        const parts = [
          [0.139, 0.72],
          [1.199, 2.545],
          [2.456, 5.013],
          [1.036, 2.081],
          [0.654, 1.554],
          [1.077, 2.774],
          [0.878, 1.598]
        ]
        const chapters = [ch(0, 'Opening Credits', null, '')]
        parts.forEach(([delta, pause], k) => {
          const i = k + 1
          const c = ch(i, `Part ${i}`, pause, `Prose of part ${i}, never announced, starts here.`, { delta, confidence: i === 1 ? 'low' : 'high' })
          c.originalStart = c.pause.start + (i === 3 ? 2.307 : 0.2)
          chapters.push(c)
        })
        const result = plan.evaluatePolicy({ source: 'aligned', snap: snapOf(chapters) })
        // Part 1 (0.72 s after the credits, low confidence) stays flagged; the others are confirmed by the gap
        expect(result.failing).to.deep.equal([{ index: 1, why: ['confidence-low', 'heading-not-heard'] }])
        // the same move from a source start outside the pause is off by it
        chapters[3].originalStart = chapters[3].pause.start - 1
        expect(plan.evaluatePolicy({ source: 'aligned', snap: snapOf(chapters) }).headingsUnspoken).to.equal(null)
      })

      it('too few moved starts give no offset', () => {
        expect(uh.familyOffset([{ delta: -2.1 }, { delta: -2.1 }, { delta: -2.1 }, { delta: 0 }])).to.equal(null)
      })

      it('the drift the snap measured (expectedDelta) explains a move as well', () => {
        const chapters = openThroat()
        chapters[1] = { ...chapters[1], reason: 'nearest-longest-pause', delta: -6.4, expectedDelta: -6.1 }
        expect(plan.evaluatePolicy({ source: 'aligned', snap: snapOf(chapters) }).failing).to.deep.equal([])
      })
    })

    describe('a title without a number that comes back (sameTitleKey)', () => {
      // A Magic Deep and Drowning: "Interstitial" bestiary entries between the chapters, never announced
      const magicDeep = () => [
        ch(0, 'Opening Credits', null, ''),
        ch(1, 'Chapter 1', 3.6, 'Chapter 1. The river ran high that spring.', { speech: { heading: true, heard: 'Chapter 1' } }),
        ch(2, 'Interstitial', 3.597, 'The vita-huvers are the souls of women who were wronged by their men.', { delta: -0.327 }),
        ch(3, 'Chapter 2', 3.61, 'Chapter 2. Fana woke before the bells.', { speech: { heading: true, heard: 'Chapter 2' } }),
        ch(4, 'Interstitial', 3.617, 'are water creatures that will lure a grown man or woman into the water.', { delta: -0.483 }),
        ch(5, 'Chapter 3', 3.62, 'Chapter 3. The road north was empty.', { speech: { heading: true, heard: 'Chapter 3' } }),
        ch(6, 'Interstitial', 3.624, 'Though the most common of the old ones, elves are seldom seen.', { reason: 'nearest-longest-pause', delta: -0.82, expectedDelta: -0.852 }),
        ch(7, 'Chapter 4', 3.63, 'Chapter 4. Nith said nothing.', { speech: { heading: true, heard: 'Chapter 4' } }),
        ch(8, 'Interstitial', 3.614, 'Moss maidens are tree spirits that protect the woods.', { reason: 'nearest-longest-pause', delta: -0.916, expectedDelta: -0.885 })
      ]

      it('A Magic Deep and Drowning: the "Interstitial" sections are a family; their starts in the chapter gap are confirmed', () => {
        expect(uh.sameTitleKey('Interstitial')).to.equal('interstitial')
        expect(uh.sameTitleKey('Chapter 4')).to.equal(null)
        const result = plan.evaluatePolicy({ source: 'aligned', snap: snapOf(magicDeep()) })
        expect(result.failing).to.deep.equal([])
        expect(result.headingsUnspoken).to.deep.equal({ confirmed: 4, families: [{ key: 'interstitial', kind: 'same', members: 4, confirmed: 4 }] })
      })

      it('a title that comes back only twice is no family', () => {
        const chapters = magicDeep().slice(0, 5)
        const result = plan.evaluatePolicy({ source: 'aligned', snap: snapOf(chapters) })
        expect(result.failing.map((f) => f.index)).to.deep.equal([2, 4])
      })

      it('what is heard in place of a name that comes back is not offered as a title (Iona: "Emmy." for "Emmie")', () => {
        const chapters = [ch(0, 'Opening Credits', null, '')]
        for (let i = 1; i <= 4; i++) chapters.push(ch(i, 'Emmie', 4.1, `Emmy. The ${i} train was late again.`))
        const result = plan.evaluatePolicy({ source: 'aligned', snap: snapOf(chapters) })
        expect(result.failing).to.deep.equal([])
        expect(result.spokenTitles).to.deep.equal([])
      })
    })
  })
})
