const { expect } = require('chai')
const sinon = require('sinon')

const Logger = require('../../../server/Logger')
const chapterbotSpeech = require('../../../server/utils/chapterbotSpeech')
const { ChapterbotError } = require('../../../server/utils/chapterbotClient')

const { tokens, tokenMatch, isHeadingExpected, heardHeading, assessSpeech, creditsAtStart, closingWordsAtStart, createVerifier } = chapterbotSpeech

describe('chapterbotSpeech', () => {
  describe('closing credits right at a back matter start (creditsAtStart, speech.credits)', () => {
    // real clips from the library sweep (8 s before and 10 s after the start, as Whisper wrote them)
    const confirmed = [
      ['Heartless Sky', 'End Credits', 'The King may fall on the day the Hydra bellows in a spiteful palace.', 'This has been Zodiac Academy 7, Heartless Sky, written by Caroline Peckham and Suzanne Valenti, narrated by'],
      ['Cursed Fates', 'End Credits', 'his eyes blossom like the shadows in my soul. Only you.', 'This has been Cursed Fates, Zodiac Academy Book 5, written by Caroline Peckham'],
      ['Grim Tidings', 'Credits', "inevitability. I'll make a list. She whispers.", 'That was Grimt Hidings by B .K. Borsen. Read by Stephen Dexter and Angelina Raca. Produced by One Night Stand Studios.'],
      ['The Island of Sea Women (a longer clip)', 'End Credits', 'Abreath, Abreath, Abreath', 'The Island of Sea Women, a novel, was written by Lisa See. Read by Jennifer Lim and Joy Osmanski.'],
      ["My Husband's Wife", 'Additional Information', '.', 'The publisher of this audiobook does not authorize the use or reproduction of any part of this audiobook in any manner for the purpose of training artificial intelligence technologies or systems.'],
      ['The Perfect Divorce (start after the last line)', 'End Credits', 'I say with a soft angelic smile.', 'This concludes the reading of The Perfect Divorce by Geneva Rose. Copyright 2025 by Geneva Rose.'],
      ['Tomorrow, and Tomorrow, and Tomorrow (the narrator introduces herself)', 'End Credits', 'Sadie had handwritten the title. He would know her handwriting anywhere.', "This is Jennifer Kim. We hope you've enjoyed this unabridged production of Tomorrow and Tomorrow and Tomorrow."],
      ['Bury Our Bones in the Midnight Soil', 'Closing Credits', 'alive and she is hungry.', 'Thank you for listening to this audio production of Bury Our Bones in the Midnight Soil by V.E. Schwab']
    ]
    for (const [name, title, before, after] of confirmed) {
      it(`${name}: "${after.slice(0, 40)}..."`, () => {
        expect(creditsAtStart(before, after)).to.equal(true)
        expect(assessSpeech(title, before, after)).to.include({ expected: false, heading: false, credits: true })
      })
    }

    it('the kind of closing words: the credits or the notice on training AI', () => {
      expect(closingWordsAtStart('This has been a Hachette Audio production of Memory Legion.')).to.equal('credits')
      expect(closingWordsAtStart('The publisher of this audiobook does not authorize the use or reproduction of any part')).to.equal('notice')
      expect(closingWordsAtStart('')).to.equal(null)
    })

    const notConfirmed = [
      // the start is in the book's last sentence: the credits come later in the clip
      ['The Perfect Divorce (start mid-sentence)', 'End Credits', "poetic. I don't have a choice Caroline. It's just who I am. I say", 'with a soft angelic smile. This concludes the reading of The Perfect Divorce'],
      // the credits began before the start (late, inside them)
      ['The Goldfinch (late)', 'End Credits', 'and the next. This has been an Hashet Audio Production of', 'The Gold Finch. Written by Donna Tartt. Read by David Pitou. Produced and directed by Cheryl Smith.'],
      ['Heartless Sky (late, after the opener)', 'End Credits', 'This has been Zodiac Academy 7, Heartless Sky,', 'written by Caroline Peckham and Suzanne Valenti, narrated by Bridget Bordeaux and Jake Bordeaux.'],
      ['the notice (late, inside it)', 'Additional Information', 'The publisher of this audiobook does not authorize the use or reproduction', 'of any part of this audiobook in any manner for the purpose of training artificial intelligence technologies or systems.'],
      // something else is said first (Whisper's "Thanks for watching." over music, or the story)
      ['The Martian', 'End Credits', 'Then I went out back to look at the stars.', 'Thanks for watching. This has been an audible studios production of The Martian, written by Andy Weir, performed'],
      ['Queen of Shadows (the last words of the book)', 'End Credits', 'Then she stepped beyond the stone. And at long last, Aylin Ash River Galithinius.', 'was home.'],
      // a name alone is no credits
      ['Uncultured', 'End Credits', 'And we get to write the end of this story.', 'This is Daniela Mess...'],
      // an opener without a credit is the story ("That was...")
      ['a story line', 'End Credits', 'She closed the door.', 'That was the last time I saw him. I never went back to the house on the hill.'],
      // "written by" alone: a story line ("a newspaper article written by my wife"), or a clip cut off after it
      ['a story line with "written by"', 'End Credits', 'There is no note. No explanation.', 'Just a crumpled newspaper article written by my wife.'],
      ['The Island of Sea Women (the clip ends after "written by")', 'End Credits', 'Abreath, Abreath, Abreath', 'The Island of Sea Women, a novel, was written by Lisa Se-'],
      // "That was" and "listening to" in the story
      ['The Green Mile ("That was my night off")', 'End Credits', 'There was really nothing left to say.', 'That was my night off. I sat in the living room of our little house smoking cigarettes, listening to the radio and'],
      ['nothing heard (Orbital)', 'End Credits', 'woodwind rainforest trance of a wild and lilting world.', ''],
      ['a dedication', 'Dedication', 'Borson. Read by Stephen Dexter and Angelina Raca.', 'for the ones who feel trapped in the shadows. Chapter 1 Darcy']
    ]
    for (const [name, title, before, after] of notConfirmed) {
      it(`not at the start: ${name}`, () => {
        expect(assessSpeech(title, before, after)).to.not.have.property('credits')
      })
    }

    it('a chapter heading title is never confirmed by credits (it expects its heading)', () => {
      const speech = assessSpeech('Chapter 65', 'It is a promise I can keep.', 'We hope you have enjoyed this Brilliance audio production. Performance copyright 2025.')
      expect(speech).to.include({ expected: true }).and.not.have.property('credits')
    })
  })

  describe('tokens (build-chapters.ps1 Tokens)', () => {
    it('normalises number words, roman numerals, leading zeros and apostrophes', () => {
      expect(tokens('Chapter Twelve.')).to.deep.equal(['chapter', '12'])
      expect(tokens('Chapter twenty-one')).to.deep.equal(['chapter', '21'])
      expect(tokens('Chapter Twenty')).to.deep.equal(['chapter', '20'])
      expect(tokens('CHAPTER XII')).to.deep.equal(['chapter', '12'])
      expect(tokens('Chapter 007')).to.deep.equal(['chapter', '7'])
      expect(tokens('Chapter I')).to.deep.equal(['chapter', '1'])
      expect(tokens('I said it')).to.deep.equal(['i', 'said', 'it'])
      expect(tokens("Don’t stop, Ana's")).to.deep.equal(['dont', 'stop', 'anas'])
      expect(tokens('')).to.deep.equal([])
    })

    it('does not run number words together across clause punctuation (Yellowface "Twenty. Two days later")', () => {
      expect(tokens('Twenty. Two days later')).to.deep.equal(['20', '2', 'days', 'later'])
      expect(tokens('twenty two days later')).to.deep.equal(['22', 'days', 'later'])
    })

    it('normalises ordinals, ranges read out, abbreviated months and spelling variants', () => {
      expect(tokens('June 2nd, 2012')).to.deep.equal(tokens('June 2, 2012'))
      expect(tokens('Eleventh Avenue Freak-Out')).to.deep.equal(['11th', 'avenue', 'freak', 'out'])
      expect(tokens('11th Avenue freakout')).to.deep.equal(['11th', 'avenue', 'freakout'])
      expect(tokens('twenty-first')).to.deep.equal(['21th'])
      expect(tokens('the twenty-first of May')).to.deep.equal(['the', '21', 'of', 'may'])
      expect(tokens('1981 to 1982.')).to.deep.equal(tokens('1981-1982'))
      expect(tokens('went to the store')).to.deep.equal(['went', 'to', 'the', 'store'])
      expect(tokens('Dec. 25, 2012')).to.deep.equal(tokens('December 25th, 2012'))
      expect(tokens('(cont. June 2, 2012')).to.deep.equal(tokens('Continuing June 2nd, 2012'))
      expect(tokens('Prolog.')).to.deep.equal(['prologue'])
      // a word made of roman numeral letters is not a number
      expect(tokens('Civil Van Antwerp')).to.deep.equal(['civil', 'van', 'antwerp'])
    })
  })

  describe('heardHeading', () => {
    const fixtures = [
      ["Chapter 3 The rain didn't let up...", 'Chapter 3'],
      ['Chapter Twenty-One. Morning came.', 'Chapter 21'],
      ['chapter twenty one, morning came', 'Chapter 21'],
      ['Chapter Twelve.', 'Chapter 12'],
      ['CHAPTER XII. The rain.', 'Chapter 12'],
      ['Chapter I. It began.', 'Chapter 1'],
      ['Chapter 007', 'Chapter 7'],
      ['Chapter one hundred and two. The end.', 'Chapter 102'],
      ['Chapter One Hundred. The end.', 'Chapter 100'],
      ['Prologue. In the year of the comet', 'Prologue'],
      ['Epilogue. Ten years later', 'Epilogue'],
      ['Interlude: Quasar. The ship drifted.', 'Interlude'],
      ['Part Two. The Return.', 'Part 2'],
      ['Part II: Winter', 'Part 2'],
      ['Heat two of seven. Chapter three. The track was wet.', 'Chapter 3'],
      ['Black Ice, Chapter Four. Snow.', 'Chapter 4'],
      ['End of chapter two. Chapter three.', 'Chapter 3'],
      ['End of prologue. Chapter one.', 'Chapter 1'],
      ['Chapter I It began.', 'Chapter 1'],
      ['Part V', 'Part 5'],
      ['Chapter One. Two days later.', 'Chapter 1'],
      ['Chapter one hundred twenty one.', 'Chapter 121'],
      // Peck & Peck: the narrator reads the number alone
      ["One. I've been called a thief, a rebel, an upstart", 'Chapter 1'],
      ['84. As you know, I am an identical twin', 'Chapter 84'],
      ['Twenty-one. The rain came back.', 'Chapter 21'],
      ['One hundred and two. The end.', 'Chapter 102'],
      ['Seven!', 'Chapter 7']
    ]
    for (const [after, heard] of fixtures) {
      it(`hears "${heard}" in "${after}"`, () => {
        expect(heardHeading(after)).to.equal(heard)
      })
    }

    const misses = [
      ['nothing heard', ''],
      ['no heading', 'The rain had not stopped for three days.'],
      ['heading more than 5 words in', 'and she never looked back again. Chapter Twelve. The rain'],
      ['"chapter" without a number', 'Chapter. The rain had not stopped.'],
      ['"part" in prose', 'Part of me wanted to stay.'],
      ['"chapter" in prose', 'That chapter of my life was over.'],
      ['a word made of roman numeral letters', 'Chapter civil war had begun.'],
      ['the previous chapter closing', 'End of chapter two. And so it was.'],
      ['the pronoun I after part', 'The part I liked best was'],
      ['the pronoun I after a heading word', 'Part I was afraid of the dark.'],
      ['number words it cannot read', 'chapter one thousand'],
      ['number words run together', 'Chapter twenty twenty'],
      ['a number that runs into the sentence', 'One day she left.'],
      ['a number of things', 'Two of them stayed behind.'],
      ['a year', '1967. The summer of love.'],
      ['the pronoun I first', "I. I've been called a thief"],
      ['two numbers', '2 3. Go.'],
      ['a bare number later in the clip', 'She waited. Three. Then nothing.'],
      ['a number with a comma', 'Seven, she said nothing.'],
      // Onyx Storm opens chapters with in-world excerpts read before the chapter's own number
      ['a chapter the text quotes', 'An excerpt from Chapter 1 The Tactical Guide to Defeating Dragons by Colonel Elijah Joban.'],
      ['a chapter the text refers to', 'As you will see Chapter 3 explains it.'],
      ['a chapter named in a sentence', 'And in chapter two we learned.'],
      // The Perfect Child: "Case #5243" heard as "6.5243 Interview"
      ['a decimal number', '6.5243 Interview – Piper Goldstein You are saying that'],
      ['a decimal number with a comma', '3,5 million years ago.'],
      ['not a string', undefined]
    ]
    for (const [name, after] of misses) {
      it(`hears nothing: ${name}`, () => {
        expect(heardHeading(after)).to.equal(null)
      })
    }
  })

  describe('textAfterAnchor', () => {
    it('cuts a context clip after the words the before clip ended with (Peck & Peck at 24059 s)', () => {
      const before = 'sex with people named Moonstar. In fact, I wasn’t having sex at all.'
      expect(chapterbotSpeech.textAfterAnchor("In fact, I wasn't having sex at all. 36. After lunch, how...", before)).to.equal('36. After lunch, how...')
      expect(heardHeading(chapterbotSpeech.textAfterAnchor("In fact, I wasn't having sex at all. 36. After lunch", before))).to.equal('Chapter 36')
      // the last occurrence counts
      expect(chapterbotSpeech.textAfterAnchor('sex at all. Then sex at all. 37. Next', before)).to.equal('37. Next')
      expect(chapterbotSpeech.textAfterAnchor('Something else entirely.', before)).to.equal(null)
      // Whisper hears the anchor a little differently in the two clips
      expect(chapterbotSpeech.textAfterAnchor('destined to let him down. 65. Just as I thought.', 'different from the others, destined to let them down.')).to.equal('65. Just as I thought.')
      expect(chapterbotSpeech.textAfterAnchor('anything', 'too short')).to.equal(null)
    })
  })

  describe('tokenMatch', () => {
    it('allows spelling variants of title words', () => {
      expect(tokenMatch('clare', 'claire')).to.equal(true)
      expect(tokenMatch('claires', 'claire')).to.equal(true)
      expect(tokenMatch('ava', 'eva')).to.equal(true)
      expect(tokenMatch('catherine', 'katherine')).to.equal(true)
      expect(tokenMatch('chapters', 'chapter')).to.equal(true)
    })

    it('keeps different words, short words and numbers apart', () => {
      expect(tokenMatch('clara', 'claire')).to.equal(false)
      expect(tokenMatch('hannah', 'claire')).to.equal(false)
      expect(tokenMatch('eli', 'eva')).to.equal(false)
      expect(tokenMatch('evan', 'eva')).to.equal(false)
      expect(tokenMatch('mark', 'mary')).to.equal(false)
      expect(tokenMatch('12', '1')).to.equal(false)
      expect(tokenMatch('21st', '21')).to.equal(false)
      expect(tokenMatch('ab', 'eb')).to.equal(false)
      expect(tokenMatch('', 'eva')).to.equal(false)
    })

    it('does not take a common word that sounds alike for the title word', () => {
      const pairs = [
        ['right', 'night'],
        ['rather', 'father'],
        ['later', 'water'],
        ['there', 'where'],
        ['horse', 'house'],
        ['bother', 'mother'],
        ['better', 'letter'],
        ['live', 'love'],
        ['last', 'lost'],
        ['tame', 'time'],
        ['ruin', 'rain'],
        ['fare', 'fire'],
        ['hype', 'hope'],
        ['ran', 'run'],
        ['tim', 'tom'],
        ['port', 'part'],
        ['ever', 'over'],
        ['and', 'end']
      ]
      for (const [heard, want] of pairs) expect(tokenMatch(heard, want), `${heard} / ${want}`).to.equal(false)
    })

    it('allows the plural or possessive of a spelling variant', () => {
      expect(tokenMatch('clares', 'claire')).to.equal(true)
      expect(tokenMatch('quaser', 'quasar')).to.equal(true)
      // "qu" and "kw" are the same letters said (spellingKey)
      expect(tokenMatch('kwasar', 'quasar')).to.equal(true)
    })

    it('allows the singular of a plural title word only after the first title word (assessSpeech), never on its own', () => {
      expect(tokenMatch('note', 'notes')).to.equal(false)
      expect(tokenMatch('well', 'wells')).to.equal(false)
      expect(tokenMatch('no', 'nos')).to.equal(false)
    })

    it('does not match by sound: a name Whisper hears with other letters is left to a better transcript', () => {
      const pairs = [
        ['laura', 'lora'], // Home is Where the Bodies Are
        ['anne', 'ann'], // The Correspondent
        ['moreno', 'marino'],
        ['arrows', 'eros'], // Smoke Gets in Your Eyes
        ['gusel', 'ghusl'], // a vowel added on top of the silent h: two changes
        ['desi', 'dezi'], // four letters: spellingKey needs both words longer
        ['vultig', 'volteeg'], // This Inevitable Ruin: other vowels
        ['hollards', 'pollards'], // The Frozen River: another first letter
        ['haddick', 'hattie'],
        ['laurentia', 'florencia'],
        ['kazuwou', 'kazuo'],
        ['charlie', 'charleigh'],
        ['miquats', 'mickwatts'],
        // common words: no plural, no other ending, no edit on top of the spelling key
        ['graze', 'grace'],
        ['rises', 'rice'],
        ['birds', 'byrd'],
        ['carries', 'carey'],
        ['lorry', 'lori'],
        ['marry', 'marie'],
        ['mary', 'marie'],
        ['rosy', 'rosie'],
        ['mini', 'minnie'],
        ['carol', 'carroll'],
        ['fills', 'phil']
      ]
      for (const [heard, want] of pairs) expect(tokenMatch(heard, want), `${heard} / ${want}`).to.equal(false)
    })

    it('hears a name spelled with other letters for the same sound (spellingKey, no edit tolerance on top)', () => {
      const pairs = [
        ['emmy', 'emmie'], // Iona Iverson's Rules for Commuting
        ['emmie', 'emmy'],
        ['nelly', 'nellie'],
        ['school', 'skool'], // Smoke Gets in Your Eyes ("Deth Skool")
        ['sibyl', 'sybil'], // The Correspondent
        ['sibylvan', 'sybilvan'], // "Sibylvan Antwerpstorn" for "Sybil Van Antwerp Stone"
        ['oberon', 'auberon'], // Memory's Legion
        ['kwasar', 'quasar'],
        ['filip', 'philip'],
        ['darcie', 'darcy'],
        ['sofia', 'sophia']
      ]
      for (const [heard, want] of pairs) expect(tokenMatch(heard, want), `${heard} / ${want}`).to.equal(true)
    })

    it('keeps names with other sounds apart', () => {
      const pairs = [
        ['player', 'claire'],
        ['evan', 'eleven'],
        ['haddick', 'hattie'],
        ['laurentia', 'florencia'],
        ['an', 'ann'],
        ['ran', 'run'],
        ['marina', 'moreno']
      ]
      for (const [heard, want] of pairs) expect(tokenMatch(heard, want), `${heard} / ${want}`).to.equal(false)
    })
  })

  describe('assessSpeech (verify-report.ps1 rules)', () => {
    const fixtures = [
      {
        name: 'heading right at the start',
        title: 'Chapter 12',
        before: 'and that, she decided, was the end of it.',
        after: 'Chapter Twelve. The rain had not stopped for three days.',
        expected: { heading: true, late: false, early: false }
      },
      {
        name: 'LATE: heading heard at the end of the before-clip',
        title: 'Chapter 12',
        before: 'was the end of it. Chapter Twelve.',
        after: 'The rain had not stopped for three days and the river',
        expected: { heading: false, late: true, early: false }
      },
      {
        name: 'EARLY: heading more than 5 words into the after-clip',
        title: 'Chapter 12',
        before: 'she turned to the window',
        after: 'and she never looked back at the house again. Chapter Twelve. The rain',
        expected: { heading: false, late: false, early: true }
      },
      {
        name: 'a short lead-in is part of the heading',
        title: 'Chapter 3',
        before: 'and then it was quiet.',
        after: 'Heat two of seven. Chapter three. The track was wet.',
        expected: { heading: true, late: false, early: false }
      },
      {
        name: 'roman numerals in the title match spoken numbers',
        title: 'Chapter XXI',
        before: 'the door closed.',
        after: 'Chapter twenty one. Morning came.',
        expected: { heading: true, late: false, early: false }
      },
      {
        name: 'a list index is not read out',
        title: '3. Prologue',
        before: 'Opening credits music fades out.',
        after: 'Prologue. In the year of the comet',
        expected: { heading: true, late: false, early: false }
      },
      {
        name: 'heard in both clips is not LATE when the after-clip starts with it',
        title: 'Chapter 4',
        before: 'end of chapter 4 she said',
        after: 'Chapter four. Snow.',
        expected: { heading: true, late: false, early: false }
      },
      {
        name: 'named titles get heading but never LATE or EARLY',
        title: 'The Ashes of Rome',
        before: 'and so it ended. The Ashes of Rome.',
        after: 'one two three four five six seven, The Ashes of Rome',
        expected: { heading: false, late: false, early: false }
      },
      {
        name: 'named title heard at the start',
        title: 'The Ashes of Rome',
        before: 'and so it ended.',
        after: 'The Ashes of Rome. It began with fire.',
        expected: { heading: true, late: false, early: false }
      },
      {
        name: 'QA The Last Flight: a name title heard with another spelling (Claire / Clare)',
        title: 'Claire',
        before: 'and she hung up without another word.',
        after: 'Clare. Monday, February 21st. The day before the crash. The sound of the shower',
        expected: { heading: true, late: false, early: false, heard: null }
      },
      {
        name: 'a short name title heard with a vowel swapped (Eva / Ava)',
        title: 'Eva',
        before: 'the line went dead.',
        after: 'Ava. Berkeley, California. August 1999.',
        expected: { heading: true, late: false, early: false }
      },
      {
        name: 'a name title heard exactly, after a short lead-in',
        title: 'Claire',
        before: 'she closed the door.',
        after: 'Part two. Claire. Tuesday, February 22nd.',
        expected: { heading: true, late: false, early: false }
      },
      {
        name: 'a possessive is the same name',
        title: 'Claire',
        before: 'nothing more.',
        after: "Claire's phone rang at six.",
        expected: { heading: true, late: false, early: false }
      },
      {
        name: 'a different name is not the heading',
        title: 'Claire',
        before: 'and she hung up without another word.',
        after: 'Eva. Berkeley, California. August 1999. The day began',
        expected: { heading: false, late: false, early: false }
      },
      {
        name: 'a similar but different name is not the heading (Claire / Clara)',
        title: 'Claire',
        before: 'and she hung up.',
        after: 'Clara. Monday, February 21st.',
        expected: { heading: false, late: false, early: false }
      },
      {
        name: 'a short name with more than a vowel changed is not the heading (Eva / Eli)',
        title: 'Eva',
        before: 'the line went dead.',
        after: 'Eli. Berkeley, California.',
        expected: { heading: false, late: false, early: false }
      },
      {
        name: 'the name more than 5 words in is not the heading',
        title: 'Claire',
        before: 'and so.',
        after: 'On the day before the crash, everyone at the house said Clare woke early.',
        expected: { heading: false, late: false, early: false }
      },
      {
        name: 'numbers never match fuzzily',
        title: 'Chapter 1',
        before: 'the end.',
        after: 'Chapter twelve. The rain.',
        expected: { heading: false, late: false, early: false }
      },
      {
        name: 'not LATE when the heading heard before the start is a different word (Quasar / Kestrel)',
        title: 'Interlude Quasar',
        before: 'and that was all. Interlude. Kestrel.',
        after: 'The ship drifted on for days.',
        expected: { heading: false, late: false, early: false }
      },
      {
        name: 'LATE uses the same spelling tolerance (Quasar / Quaser)',
        title: 'Interlude Quasar',
        before: 'and that was all. Interlude. Quaser.',
        after: 'The ship drifted on for days.',
        expected: { heading: false, late: true, early: false }
      },
      {
        name: 'EARLY uses the same spelling tolerance (Quasar / Quaser)',
        title: 'Interlude Quasar',
        before: 'music',
        after: 'This audiobook is produced by Macmillan Audio. Interlude. Quaser. The ship',
        expected: { heading: false, late: false, early: true }
      },
      {
        name: 'a single-word title is not heard in a common word that sounds alike (Night / Right)',
        title: 'Night',
        before: 'and then she slept.',
        after: 'Right, so where were we?',
        expected: { heading: false, late: false, early: false }
      },
      {
        name: 'a single-word title is not heard in a common word that sounds alike (Father / rather)',
        title: 'Father',
        before: 'and then she slept.',
        after: 'I would rather not say.',
        expected: { heading: false, late: false, early: false }
      },
      {
        name: 'a title with a stop word is not heard in a common word that sounds alike (The Letter / Better)',
        title: 'The Letter',
        before: 'and then she slept.',
        after: 'Better late than never.',
        expected: { heading: false, late: false, early: false }
      },
      {
        name: 'a near miss on the heading word does not make the start LATE (Part / port)',
        title: 'Part Two',
        before: 'and so it went. Port two.',
        after: 'The rain fell',
        expected: { heading: false, late: false, early: false }
      },
      {
        name: 'a near miss on the heading word does not count as the start of the heading (Part / port)',
        title: 'Part One',
        before: 'and so it went. Part one.',
        after: 'Port one is open.',
        expected: { heading: false, late: true, early: false }
      },
      {
        name: 'front matter not read out is not expected (Dedication)',
        title: 'Dedication',
        before: 'This is Macmillan Audio.',
        after: 'For my mother, who taught me to read.',
        expected: { heading: false, late: false, early: false },
        headingExpected: false
      },
      {
        name: 'front matter not read out is not expected (Epigraph)',
        title: 'Epigraph',
        before: 'for my mother.',
        after: 'We are all of us broken, that is how the light gets in.',
        expected: { heading: false, late: false, early: false },
        headingExpected: false
      },
      {
        name: 'front matter that is read out is still heard',
        title: 'Dedication',
        before: 'This is Macmillan Audio.',
        after: 'Dedication. For my mother.',
        expected: { heading: true, late: false, early: false },
        headingExpected: false
      },
      {
        name: 'the chapter number read out alone (Keep Them Close)',
        title: 'Chapter 2: Allison',
        before: 'the truck lurched toward the rail.',
        after: '2. Allison. By some small miracle, the truck does not collide.',
        expected: { heading: true, late: false, early: false }
      },
      {
        name: 'another number first is not the heading',
        title: 'Chapter 2: Allison',
        before: 'she said.',
        after: '3. Allison. The crowd is on its feet.',
        expected: { heading: false }
      },
      {
        name: 'the list number of the title read out (Six of Crows "5. Kaz", Whisper writes "Caz")',
        title: '5. Kaz',
        before: 'and the harbor went quiet.',
        after: '5. Caz Caz followed East Stave toward the harbor',
        expected: { heading: true, heard: 'Chapter 5' }
      },
      {
        name: 'a number alone at front matter is not a heading heard (Whisper writes "2. Jim" for "To Jim")',
        title: 'Dedication',
        before: 'by Kelly Tager.',
        after: '2. Jim Patterson For everything you taught me.',
        expected: { heading: false, heard: null },
        headingExpected: false
      },
      {
        name: 'composite title: the part name, an epigraph, then the chapter heading (The Knave and the Moon)',
        title: 'The Joust - Chapter 5: My Queen, the Last Diviner, Five days earlier',
        before: "We're fighting in a tournament, boys.",
        after: 'The joust, not all that are lost, are gone. Chapter 5. My Queen.',
        expected: { heading: true, late: false, early: false }
      },
      {
        name: 'composite title: the part name alone, spelt differently, with the chapter heading past the clip',
        title: 'Feats of Strength - Chapter 16: Ghosts in the Yard',
        before: 'Hello, Bartholomew.',
        after: 'Feet of strength. The lowest creature can still reach the highest peak.',
        expected: { heading: true }
      },
      {
        name: 'composite title: a short part name has to be heard whole',
        title: 'The Hunt - Chapter 21: Playacting',
        before: 'along with it.',
        after: 'The hunt. Even death bears its flowers.',
        expected: { heading: true }
      },
      {
        name: 'composite title: another chapter number is not its heading',
        title: 'The Hunt - Chapter 21: Playacting',
        before: 'along with it.',
        after: 'Chapter 22. Light, in stone.',
        expected: { heading: false, heard: 'Chapter 22' }
      },
      {
        name: 'composite title: the part name later in prose is not its heading',
        title: 'The Joust - Chapter 5: My Queen',
        before: 'she said.',
        after: 'Everyone in the city came out to watch the joust that morning.',
        expected: { heading: false }
      },
      {
        name: 'a publisher promo after the credits is back matter (Raising Readers)',
        title: 'Raising Readers',
        before: 'visit joinraisingreaders.com. Let us keep reading.',
        after: 'This has been a Hachette audio production of The Knave and the Moon.',
        expected: { heading: false },
        headingExpected: false,
        credits: true
      },
      {
        name: 'a section that sounds like the credits is back matter whatever its title',
        title: 'The Storm Breaks',
        before: 'and that was the end.',
        after: 'This has been a Macmillan Audio production. Copyright 2024.',
        expected: { heading: false },
        headingExpected: false,
        credits: true
      },
      {
        name: 'credits speech never makes a chapter heading title back matter',
        title: 'Chapter 12',
        before: 'and that was the end.',
        after: 'You have been listening to chapter twelve. This has been a Macmillan Audio production.',
        expected: { late: false }
      },
      {
        name: 'another list number read out first is another chapter, even with the same name (The Last Flight)',
        title: '2. Claire, Monday, February 21',
        before: 'and so.',
        after: '3. Clare. Tuesday, February 22nd.',
        expected: { heading: false, heard: 'Chapter 3' }
      },
      {
        name: 'a bare number heard at a title of another number is another heading',
        title: 'Chapter 3',
        before: 'she said.',
        after: 'One. I have been called a thief.',
        expected: { heading: false, heard: 'Chapter 1' }
      },
      // real lab cases (heading-matcher-too-strict): the narrator reads the heading, Whisper writes it another way
      {
        name: 'Home is Where the Bodies Are: the list number of "10: Lora" read first is its heading ("10. Laura")',
        title: '10: Lora',
        before: '1999 and 15 year old me is on screen.',
        after: '10. Laura. 1999. The camcorder sits heavily on my shoulder.',
        expected: { heading: true, heard: 'Chapter 10' }
      },
      {
        name: 'Home is Where the Bodies Are: another list number read first is another chapter ("11. Laura" for "10: Lora")',
        title: '10: Lora',
        before: '1999 and 15 year old me is on screen.',
        after: '11. Laura. 1999. The camcorder sits heavily on my shoulder.',
        expected: { heading: false, heard: 'Chapter 11' }
      },
      {
        name: 'a time of day is no list number ("12:30 AM")',
        title: '12:30 AM',
        before: 'she said.',
        after: '12. She ran down the stairs and out of the door.',
        expected: { heading: false }
      },
      {
        name: 'The Night We Lost Him: "Prolog" for Prologue',
        title: 'Prologue',
        before: 'carried you through this world. Jane Hirschfield.',
        after: 'Prolog. He knew any biographer would decide that the story of his life could be summarized by this.',
        expected: { heading: true, late: false, early: false, heard: 'Prologue' }
      },
      {
        name: 'The Night We Lost Him: an ordinal and a compound ("11th Avenue freakout" for "13. Eleventh Avenue Freak-Out")',
        title: '13. Eleventh Avenue Freak-Out',
        before: 'Then you can go ahead and throw that ring of yours away.',
        after: '11th Avenue freakout. On the way to the taxi line at JFK, my phone buzzes with an incoming call.',
        expected: { heading: true }
      },
      {
        name: 'The Bright Years: a range read out ("1981 to 1982")',
        title: '1981-1982',
        before: 'It would break us if he knew I already have one.',
        after: '1981 to 1982. When I open my front door, Ryan has a chambre tie and a hairless',
        expected: { heading: true }
      },
      {
        name: 'The Bright Years: "Part Two: Jet" read without "Part"',
        title: 'Part Two: Jet',
        before: 'Her headphones are back over her ears.',
        after: '2. Jet. 2001. Mosquitoes are eating through our DEET, and my sandal strap just broke.',
        expected: { heading: true, late: false, early: false }
      },
      {
        name: 'In the Dream House: title words run together ("Dreamhouse as pick a risk")',
        title: 'Dream House as Picaresque',
        before: 'No one would stop you.',
        after: 'Dreamhouse as pick a risk.',
        expected: { heading: true }
      },
      {
        name: 'In the Dream House: the roman numeral title "I" read as "One"',
        title: 'I',
        before: 'measured the emptiness by its small sound.',
        after: 'One. Aeros, limbs, slackener shakes me again.',
        expected: { heading: true, heard: 'Chapter 1' }
      },
      {
        name: 'Smoke Gets in Your Eyes: a name mishear ("Arrows and Thanatos" for "Eros and Thanatos") is another first word',
        title: 'Eros and Thanatos',
        before: "The Low Woman on Death's Totem Pole. Me.",
        after: 'Arrows and Thanatos. The house I grew up in on Punele Place had a swimming pool',
        expected: { heading: false }
      },
      {
        name: 'Smoke Gets in Your Eyes: a word split by Whisper ("bubble-lating" for "Bubblating")',
        title: 'Bubblating',
        before: 'I had to figure out a way to be with him.',
        after: 'bubble-lating. The day started innocently enough.',
        expected: { heading: true }
      },
      {
        name: 'Smoke Gets in Your Eyes: a name mishear ("Gusel" for "Ghusl") is not matched by sound',
        title: 'Ghusl',
        before: 'and ever so gradually starting to break clear of it.',
        after: 'Gusel. The Buddha of Buddhism fame was born Siddhartha Gautama in what is now Nepal.',
        expected: { heading: false }
      },
      {
        name: 'Smoke Gets in Your Eyes: "Death School" for "Deth Skool" (sch / sk)',
        title: 'Deth Skool',
        before: "The only thing that's certain is that nothing ever is.",
        after: 'Death School A week before I started classes at Cypress College of Mortuary Science',
        expected: { heading: true }
      },
      {
        name: 'First Lie Wins: "Luca Moreno" for "Lucca Marino"',
        title: 'Lucca Marino: Ten Years Ago',
        before: 'Her name is not Luca Moreno. Mine is.',
        after: 'Luca Moreno, 10 years ago. I inch the window open slowly.',
        expected: { heading: true }
      },
      {
        name: 'First Lie Wins: "Chapter" garbled ("After 14. Present day.")',
        title: 'Chapter 14: Present Day',
        before: 'We walk hand in hand into the house.',
        after: "After 14. Present day. I'm up earlier than usual for a Sunday morning.",
        expected: { heading: true, late: false, early: false }
      },
      {
        name: 'Black Ice: "Chapter" garbled before the number alone ("You After 30.")',
        title: 'Chapter 30',
        before: 'His eyes locked on mine, almost as smart.',
        after: 'You After 30. Calvin brought me chicken broth and bread for dinner.',
        expected: { heading: true }
      },
      {
        name: 'a number running into the sentence is not the heading ("After 30 minutes")',
        title: 'Chapter 30',
        before: 'she said.',
        after: 'After 30 minutes Calvin brought me chicken broth.',
        expected: { heading: false }
      },
      {
        name: 'First Lie Wins: most words of a longer title ("Alias, E.V. Porter, four months ago")',
        title: 'Alias: Evie Porter: Four Months Ago',
        before: 'But for one blessed week, there is quiet.',
        after: "Alias, E.V. Porter, four months ago. It's Thursday, and Ryan Sumner is right on time.",
        expected: { heading: true }
      },
      {
        name: 'Keep Them Close: "Epilogue: Chapter 73: Allison" read without "Chapter"',
        title: 'Epilogue: Chapter 73: Allison',
        before: "and find my husband's killer. And you did. Thank you.",
        after: 'Epilogue 73. Alison. The crowd is on its feet.',
        expected: { heading: true, late: false, early: false, heard: 'Epilogue' }
      },
      {
        name: 'The Correspondent: an e-mail heading read out ("2. Grandma Alice Livingston at Yahoo.com")',
        title: 'TO: grandmaalicelivingston@yahoo.com',
        before: "I haven't told Bruce or Fiona.",
        after: '2. Grandma Alice Livingston at Yahoo.com From Sibyl Van Antwerp at AOL.com Date June 2nd',
        expected: { heading: true, heard: 'Chapter 2' }
      },
      {
        name: 'The Correspondent: an e-mail heading with a name mishear ("2. Civil Van Antwerp at AOL.com") is not heard',
        title: 'TO: sybilvanantwerp@aol.com',
        before: 'Do get back to me. Warm regards, sibil.',
        after: '2. Civil Van Antwerp at AOL.com. From JamesW Landy at Gmail.com. Date January 18, 2013.',
        expected: { heading: false }
      },
      {
        name: 'The Correspondent: an e-mail address with digits read out in words',
        title: 'TO: Mansourebas850@hotmail.com',
        before: 'Still reading the Round House, Louise Erdrich. Sibyl.',
        after: 'to Mansour E-Bass 850 at Hotmail.com from sibylvanantwerp at AOL.com date November 11th',
        expected: { heading: true }
      },
      {
        name: 'The Correspondent: a date with an ordinal and an abbreviated month',
        title: '(cont. Dec. 25, 2014, previous pages UNSENT)',
        before: 'How is Harry Landy doing?',
        after: 'Continuing December 25th, 2014, previous pages, on-cent. Merry Christmas.',
        expected: { heading: true }
      },
      {
        name: 'The Correspondent: another date is another letter, even with most words heard',
        title: 'June 2, 2012',
        before: 'more of an inconvenience than anything else honestly.',
        after: 'June 3rd, 2012. Dear Mr. Lubeck, thank you for the roses.',
        expected: { heading: false }
      },
      {
        name: 'The Correspondent: "Ms. Anne Patchett" for "Ms. Ann Patchett"',
        title: 'Ms. Ann Patchett',
        before: 'Regards, Sibyl Van Antwerp.',
        after: 'Ms. Anne Patchett, care of Parnassus Books',
        expected: { heading: true }
      },
      {
        name: 'Yellowface: "Twenty. Two days later" is the heading "Twenty", not 22',
        title: 'Twenty',
        before: 'I just did not want to see you get hurt.',
        after: "Twenty. Two days later, I'm back in D.C. without a single book idea",
        expected: { heading: true, heard: 'Chapter 20' }
      },
      {
        name: 'You Did Nothing Wrong: "a year ago" for "1 Year Ago"',
        title: '1 Year Ago',
        before: "is how the three of them won't survive each other.",
        after: 'a year ago. She thinks nothing of him at first.',
        expected: { heading: true }
      },
      {
        name: 'a number title alone is never heard in "a" or "to"',
        title: '2',
        before: 'she said.',
        after: 'I went to a party and danced.',
        expected: { heading: false }
      },
      {
        name: 'The Keyhole: the singular of a plural title',
        title: "Author's Notes",
        before: 'Narrated by John M. Day and Kate Clover',
        after: "Author's note. This is a dark psychological thriller",
        // an author's note is front or back matter (not always read out), heard here all the same
        expected: { heading: true },
        headingExpected: false
      },
      {
        name: 'Piranesi: the rest of a split part has no heading read out',
        title: 'Part 2: The Other, Continued',
        before: 'And vice versa.',
        after: 'Entry for the 15th day of the 6th month in the year the Albatross came to the southwestern halls.',
        expected: { heading: false },
        headingExpected: false
      },
      {
        name: 'You Did Nothing Wrong: the publisher notice against AI training is back matter',
        title: 'Additional Information',
        before: '',
        after: 'The publisher of this audiobook does not authorize the use or reproduction of any part of this audiobook in any manner for the purpose of training artificial intelligence',
        expected: { heading: false },
        headingExpected: false,
        credits: true
      },
      {
        name: 'nothing heard',
        title: 'Chapter 9',
        before: '',
        after: '',
        expected: { heading: false, late: false, early: false }
      }
    ]

    for (const f of fixtures) {
      it(f.name, () => {
        const speech = assessSpeech(f.title, f.before, f.after)
        // credits: only where the closing credits begin right at the start (creditsAtStart)
        expect(speech).to.have.keys(['before', 'after', 'heading', 'late', 'early', 'heard', 'expected', ...(f.credits ? ['credits'] : [])])
        expect(speech.expected).to.equal(f.headingExpected ?? true)
        expect(speech).to.include(f.expected)
        expect(speech.before).to.equal(f.before)
        expect(speech.after).to.equal(f.after)
      })
    }

    it('reports the heading heard at the start of the after-clip, whatever the title is', () => {
      // QA: the title is a file-style name, the narrator reads out a chapter number
      const speech = assessSpeech('Black Ice - Part 02', 'and the door slammed behind her.', "Chapter 3 The rain didn't let up all night.")
      expect(speech).to.include({ heading: false, late: false, early: false, heard: 'Chapter 3' })
      expect(assessSpeech('Chapter 12', 'the end.', 'Chapter Twelve. The rain had not stopped.').heard).to.equal('Chapter 12')
      expect(assessSpeech('Chapter 12', 'the end.', 'The rain had not stopped for three days.').heard).to.equal(null)
      expect(assessSpeech('Chapter 9', '', '').heard).to.equal(null)
    })

    it('hears nothing at a start flagged EARLY or LATE (the clip may hold the neighbouring chapter)', () => {
      const early = assessSpeech('Chapter 4', '', 'End of chapter three. Thank you for listening. Chapter four. The rain')
      expect(early).to.include({ heading: false, early: true, heard: null })
      const late = assessSpeech('Chapter 4', 'and that was that. Chapter four.', 'Part two. The rain had stopped.')
      expect(late).to.include({ late: true, heard: null })
      expect(heardHeading('Part two. The rain had stopped.')).to.equal('Part 2')
    })

    it('reports speech.expected = false only for front and back matter titles', () => {
      const unspoken = [
        'Epigraphs',
        'Part 2: The Other, Continued',
        'Part 6: Wave, Continued',
        'Dedication',
        'Epigraph',
        'Foreword',
        'Preface',
        'Acknowledgments',
        'Acknowledgements',
        'Opening Credits',
        'End Credits',
        'Introduction',
        'Copyright',
        'About the Author',
        'Also by Julie Clark',
        'Praise for The Last Flight',
        '2. Dedication',
        'CREDITS',
        '01 - Dedication',
        '1 Opening Credits',
        'Track 02 - Credits',
        'Forward',
        'Contents',
        'Bonus: Interview with Julia Whelan, Zac Chastain and John Green',
        'Bonus Chapter',
        'An Interview with the Author',
        'A Conversation with Julie Clark',
        'Bonus Material',
        'Q&A with the Author',
        'Author Interview',
        // notes and notices around the story (Hungerstone, Just for the Summer, Onyx Storm, The Amalfi Curse,
        // Leviathan Falls)
        "Author's Note",
        "Authors' Notes",
        'Author Note',
        'A Note from the Author',
        'Content Warning',
        'Content Warnings',
        'Trigger Warnings',
        'Content Note',
        'Disclaimer',
        'PDF Enhancement Notice',
        'Accompanying PDF',
        'Outro',
        '57. Outro'
      ]
      for (const title of unspoken) expect(isHeadingExpected(title), title).to.equal(false)
      const spoken = ['Claire', 'Eva', 'Prologue', 'Epilogue', 'Chapter 1', 'Part 2', 'The End of the Affair', 'Credit Where Due', 'Ending', 'Forward March', 'Contents Under Pressure', 'Interview', 'The Interview', '1984', '(cont. June 2, 2012, previous pages remaining UNSENT)', 'Continued', '', null]
      // ordinary chapter names that share a word with them
      spoken.push('The Author', 'A Note', 'Note to Self', 'Warning Signs', 'The Warning', 'Content', 'Outrage', 'Closing Time', 'Ending Skit', 'The Disclaimer Clause')
      for (const title of spoken) expect(isHeadingExpected(title), String(title)).to.equal(true)
      expect(assessSpeech('Opening Credits', '', 'This is Macmillan Audio.').expected).to.equal(false)
      expect(assessSpeech('Claire', '', 'Clare.').expected).to.equal(true)
    })

    it('caps the echoed transcripts', () => {
      const speech = assessSpeech('Chapter 1', 'x '.repeat(2000), 'y '.repeat(2000))
      expect(speech.before.length).to.equal(1000)
      expect(speech.after.length).to.equal(1000)
    })
  })

  describe('a part heading before the chapter heading (part and chapter share one start)', () => {
    // stored speech of the sweep: The Housemaid's Secret, The Housemaid Is Watching, The Drowning Woman, Six of Crows
    const heardBehindPart = [
      ['Chapter 1', 'Part 1. 1. Millie. 3 months earlier.', 'Chapter 1'],
      ['Chapter 46', 'Part 2. 46. Wendy. You must th-', 'Chapter 46'],
      ['Chapter 59', 'Part 3. 59. Millie. My head.', 'Chapter 59'],
      ['Chapter 60', 'Part 3 60', 'Chapter 60'],
      ['Chapter 74', 'Part 4. 74. Millie.', 'Chapter 74'],
      ['Chapter 24', 'Part 2. Hazel. 24. I was warned about Benjamin Luevald before', 'Chapter 24'],
      ['Chapter 37', "Part 3. Lee. 37. Somehow, I didn't scream.", 'Chapter 37'],
      ['Chapter 1', 'Part 1. Li. 1. In sociological terms, they call it the fundamental attribution error.', 'Chapter 1'],
      ['16. Inej', 'Part 3 Heart Sick 16 Inege Everything', 'Part 3'],
      ['Chapter 12', 'Part 2. Chapter 12. The rain came down.', 'Chapter 12'],
      ['Chapter Sixteen', 'Part 3. Bargaining. Chapter 16. Dawn was breaking as I arrived', 'Chapter 16']
    ]
    for (const [title, after, heard] of heardBehindPart) {
      it(`hears "${title}" behind the part heading in "${after.slice(0, 40)}"`, () => {
        const speech = assessSpeech(title, 'And now I will pay the ultimate price.', after)
        expect(speech).to.include({ heading: true, late: false, early: false, heard })
        expect(speech).to.have.keys(['before', 'after', 'heading', 'late', 'early', 'heard', 'expected'])
      })
    }

    it('never hears another chapter behind a part heading', () => {
      const notHeard = [
        // the chapter number read out is another chapter's
        ['Chapter 2', 'Part 1. Li. 1. In sociological terms, they call it'],
        ['Chapter 45', 'Part 2. 46. Wendy. You must th-'],
        ['Chapter 13', 'Part 2. Chapter 12. The rain came down.'],
        ['17. Inej', 'Part 3 Heart Sick 16 Inege Everything'],
        // the chapter heading is not in the clip (an epigraph after the part heading)
        ['Chapter Eleven', "Part 2. Everything that's worth having is some trouble. L.M. Montgomery. Anne of Avonlea."],
        // a number in the words after the part heading is no part name
        ['Chapter 25', 'Part 2. 20. 25. Consensual non-consent is not uncommon'],
        // "Chapter" is never a part name in front of a bare number ("Chapter 12. 9." is not "Chapter 9")
        ['Chapter 9', 'Part 2. Chapter 12. 9. Liv. A nudge'],
        // a number in the prose behind a part name
        ['Chapter 3', 'Part 2. The long road. 3 days later we left.'],
        // the part heading has to open the clip
        ['Chapter 46', 'and then. Part 2. 46. Wendy.']
      ]
      for (const [title, after] of notHeard) expect(assessSpeech(title, 'x y z', after).heading, `${title} | ${after}`).to.equal(false)
    })

    it('hears behind a part heading what the plain clip hears ("Chapter 9 Live" is "Chapter 9 - Liv" since the name spelling rules)', () => {
      for (const [title, after] of [
        ['Chapter 9 - Liv', 'Chapter 9 Live Anudge Brandon in the ribs'],
        ['Chapter 9 - Liv', 'Chapter 8 Live Anudge Brandon in the ribs'],
        ['Chapter 46', '46. Wendy.'],
        ['Chapter 45', '46. Wendy.']
      ]) {
        expect(assessSpeech(title, 'x y z', `Part 2. ${after}`).heading, `${title} | Part 2. ${after}`).to.equal(assessSpeech(title, 'x y z', after).heading)
      }
    })

    it('leaves a part title and its own heading to the plain rules', () => {
      expect(assessSpeech('Part One', '', 'Part 1. Chapter 1. It began.')).to.include({ heading: true, heard: 'Part 1' })
      expect(assessSpeech('Part Two', '', 'Part 1. 1. Millie.').heading).to.equal(false)
    })

    it('hears a zero after a heading word ("Chapter 0" at the "Part Zero" of All the Light We Cannot See)', () => {
      expect(heardHeading('Chapter 0. 7 August 1944.')).to.equal('Chapter 0')
      expect(heardHeading('Part Zero')).to.equal('Part 0')
      expect(heardHeading('Chapter zero one')).to.equal(null)
      expect(heardHeading('Zero. The rain')).to.equal(null)
    })

    it('reads the part heading a clip opens with', () => {
      const lead = (t) => chapterbotSpeech.leadingPartHeading(chapterbotSpeech.headingWords(t))
      expect(lead('Part 2. Hazel. 24.')).to.deep.equal({ part: 'Part 2', end: 2 })
      expect(lead('Part Twenty One: The End')).to.deep.equal({ part: 'Part 21', end: 3 })
      expect(lead('Part. Of me')).to.equal(null)
      expect(lead('Part of me wanted to stay')).to.equal(null)
      expect(lead('The part 2')).to.equal(null)
    })
  })

  describe("the book's closing words in the list's closing run (atEnd)", () => {
    const { bookClosingAtStart, storyEndedBefore, atListEnd } = chapterbotSpeech

    // real verdicts from the lab sweep: the last list entries sit on the closing words, whatever the list calls them
    const closing = [
      {
        name: 'The Girls in the Cabin: "Chapter 65" on the credits',
        title: 'Chapter 65',
        before: "I promise, Billy, no matter what. And I mean it. It's a promise I can keep.",
        after: 'We hope you have enjoyed this brilliant audio production. Performance Copyright 2025.'
      },
      { name: 'The Keyhole: "Chapter 48" on "The end."', title: 'Chapter 48', before: 'Edward, Edward Rochester, all along.', after: 'The end.' },
      { name: 'The Boyfriend: "68 Closing" on "The End."', title: '68 Closing', before: 'to my apartment to get ready for dinner. //', after: 'The End.' },
      {
        name: 'The Housemaid: "The Housemaid - 65" on "This has been <title>, written by..."',
        title: 'The Housemaid - 65',
        before: 'to be the first to know when another dark, twisty thriller from Freedom McFadden is out.',
        after: 'This has been The House Made, written by freedom McFadden, narrated by Lauren Almond. Copyright...'
      },
      {
        name: 'The Eye of the Bedlam Bride: "Ending Skit" after the story\'s "The End."',
        title: 'Ending Skit',
        before: 'The End.',
        after: 'Boss! Boss! Princess Donut just sent out a newsletter to the official Princess Posse group!'
      },
      { name: "a narrator's thanks with the credits", title: 'Chapter 30', before: 'and she was gone.', after: "Thank you for listening to The Wind, narrated by Jane Doe. You've been listening to an audiobook." }
    ]
    for (const f of closing) {
      it(`${f.name}: back matter at the list's end`, () => {
        const speech = assessSpeech(f.title, f.before, f.after, { atEnd: true })
        expect(speech).to.include({ expected: false, heading: false, late: false, early: false, heard: null })
        // credits: true where the credits themselves open the clip (creditsAtStart), never on "The end." alone
        const credits = speech.credits === true
        expect(credits).to.equal(!/^the end\b/i.test(f.after) && !f.before.startsWith('The End'))
        expect(speech).to.have.keys(['before', 'after', 'heading', 'late', 'early', 'heard', 'expected', ...(credits ? ['credits'] : [])])
      })
      it(`${f.name}: still expected anywhere else in the list`, () => {
        expect(assessSpeech(f.title, f.before, f.after).expected).to.equal(true)
        expect(assessSpeech(f.title, f.before, f.after, { atEnd: false }).expected).to.equal(true)
      })
    }

    it('no closing words, no back matter, even at the list end', () => {
      // the last chapter's own words
      expect(assessSpeech('Chapter 48', 'Edward, Edward Rochester, all along.', 'Six months later. The house was quiet.', { atEnd: true }).expected).to.equal(true)
      // the last lines of a story are no credits without a credit in them
      expect(assessSpeech('Chapter 30', 'and she was gone.', 'This has been the longest night of my life. I sat down by the fire.', { atEnd: true }).expected).to.equal(true)
      expect(assessSpeech('Chapter 30', 'and she was gone.', 'We hope you enjoyed the party, he said. Then the lights went out.', { atEnd: true }).expected).to.equal(true)
      // "The end" inside a sentence, or later in the clip, is the story
      expect(assessSpeech('Chapter 30', 'and she was gone.', 'The end of the road was near. We walked on.', { atEnd: true }).expected).to.equal(true)
      expect(assessSpeech('Chapter 30', 'and she was gone.', 'She turned around. The end.', { atEnd: true }).expected).to.equal(true)
      // a chapter heading title right after "The end." needs the closing words at its own start: a bonus chapter after
      // the story reads its heading
      expect(assessSpeech('Chapter 48', 'The end.', 'Two years earlier. The house was quiet.', { atEnd: true }).expected).to.equal(true)
      expect(assessSpeech('48 Bonus Scene', 'The end.', 'Bonus scene. The house was quiet.', { atEnd: true }).expected).to.equal(false)
    })

    it("a chapter's own outro is no closing credits: that chapter began before the start", () => {
      const after = 'You have been listening to chapter twelve. This has been a Macmillan Audio production.'
      expect(bookClosingAtStart(after)).to.equal(false)
      expect(assessSpeech('Chapter 12', 'and that was the end.', after, { atEnd: true }).expected).to.equal(true)
      expect(bookClosingAtStart('This has been part one of The Wind, narrated by Jane Doe.')).to.equal(false)
    })

    it('a heading heard at a start in the closing run is still reported', () => {
      const speech = assessSpeech('Chapter 48', 'all along.', 'Chapter 48. The end.', { atEnd: true })
      expect(speech).to.include({ heading: true, heard: 'Chapter 48', expected: true })
    })

    it('bookClosingAtStart: "The end." or the credits from the first sentence on', () => {
      expect(bookClosingAtStart('The End.')).to.equal(true)
      expect(bookClosingAtStart('The end!  Thank you.')).to.equal(true)
      expect(bookClosingAtStart("I hope you've enjoyed this unabridged production of The Amalfi Curse by Sarah Penner.")).to.equal(true)
      expect(bookClosingAtStart('This concludes the reading of The Perfect Divorce, written by Jeneva Rose.')).to.equal(true)
      expect(bookClosingAtStart('')).to.equal(false)
      expect(bookClosingAtStart('He said it was the end.')).to.equal(false)
      expect(bookClosingAtStart('The rain fell. This has been a Macmillan Audio production.')).to.equal(false)
    })

    it('storyEndedBefore: the before clip\'s last sentence is "The end."', () => {
      expect(storyEndedBefore('The End.')).to.equal(true)
      expect(storyEndedBefore('She smiled. The end.')).to.equal(true)
      expect(storyEndedBefore('The end. And then she left.')).to.equal(false)
      expect(storyEndedBefore('It was the end.')).to.equal(false)
      expect(storyEndedBefore('')).to.equal(false)
    })

    it('atListEnd: every title after the start is front or back matter', () => {
      const titles = ['Opening Credits', 'Chapter 47', 'Chapter 48', 'End Credits', 'Raising Readers']
      expect(atListEnd(titles, 2)).to.equal(true)
      expect(atListEnd(titles, 3)).to.equal(true)
      expect(atListEnd(titles, 4)).to.equal(true)
      expect(atListEnd(titles, 1)).to.equal(false)
      expect(atListEnd(['Chapter 1', 'Epilogue', 'Credits'], 0)).to.equal(false)
      expect(atListEnd(titles, 5)).to.equal(false)
      expect(atListEnd(titles, -1)).to.equal(false)
      expect(atListEnd(null, 0)).to.equal(false)
    })

    it('the verifier hears the closing words at the last starts of the list only', async () => {
      const timeline = [{ index: 0, path: '/books/A/1.mp3', offset: 0, duration: 4000 }]
      const results = {
        1000: ['the house was quiet.', 'The end.'],
        2000: ['all along.', 'The end.'],
        3000: ['The end.', 'This has been The Wind, written by Jane Doe, narrated by John Roe.']
      }
      const client = {
        mapFiles: () => [{ path: 'A/1.mp3', offset: 0, duration: 4000 }],
        verify: async ({ starts }) => ({ results: starts.map((start) => ({ start, before: results[start][0], after: results[start][1] })) })
      }
      const titles = ['Chapter 1', 'Chapter 2', 'Chapter 3', 'End Credits']
      const proposals = [0, 1000, 2000, 3000].map((s, index) => ({ index, originalStart: s, proposedStart: s, reason: 'inside-pause', confidence: 'high', pause: null }))
      const { verdicts } = await createVerifier({ titles, client }).verify({ proposals, timeline })
      expect(verdicts.map((v) => [v.index, v.speech.expected])).to.deep.equal([
        [1, true],
        [2, false],
        [3, false]
      ])
      // titles of a batch only (listComplete false): the closing run is not known, so nothing is back matter by place
      const batch = await createVerifier({ titles, client, listComplete: false }).verify({ proposals, timeline })
      expect(batch.verdicts.map((v) => [v.index, v.speech.expected])).to.deep.equal([
        [1, true],
        [2, true],
        [3, false]
      ])
    })
  })

  describe('a named heading word Whisper wrote one letter off (garbledNamedHeading)', () => {
    const { garbledNamedHeading } = chapterbotSpeech
    const ruinBefore = "my life I'm glad we live so far out in the middle of nowhere."

    it('reads "Prolong." as "Prologue." (This Inevitable Ruin, base.en clips at the start)', () => {
      for (const after of ['Prolong. Christmas morning.', 'Prolong. Christmas morning. Polly took another long drink of coffee.']) {
        expect(assessSpeech('Prologue', ruinBefore, after)).to.include({ heading: true, early: false, late: false, heard: 'Prologue' })
      }
      expect(heardHeading('Prolong. Christmas morning.')).to.equal('Prologue')
    })

    it('hears the stored locator clip with the GPU transcript\'s filler before the second "Prolog." as heard at the start, not EARLY', () => {
      // the stored verdict of run uh2 (heading-located, flagged confidence-low + early + heading-not-heard)
      const after = "I'm Prolong. glad we all have a good time. Prolog. Christmas morning. Polly Holly took another long drink of coffee."
      expect(assessSpeech('Prologue', ruinBefore, after)).to.include({ heading: true, early: false, late: false, heard: 'Prologue' })
    })

    it('words one letter off the named heading words, and nothing else', () => {
      expect(garbledNamedHeading('prolong')).to.equal('prologue')
      expect(garbledNamedHeading('epiloque')).to.equal('epilogue')
      expect(garbledNamedHeading('interludes')).to.equal('interlude')
      for (const w of ['prologue', 'prolog', 'epilogue', 'interlude', 'prolonged', 'prolonging', 'prologues2', 'interlope', 'epileptic', 'chapter', 'charter', 'party', 'pro', 'prolo']) {
        expect(garbledNamedHeading(w), w).to.equal(null)
      }
    })

    it('only where the word is a clause of its own, and only where a heading is listened for', () => {
      // prose: "prolong" runs on into its object
      expect(assessSpeech('Prologue', ruinBefore, 'Prolong the agony as long as you can, he said.')).to.include({ heading: false, heard: null })
      expect(heardHeading('Prolong the agony as long as you can.')).to.equal(null)
      // a clause that ends the clip without punctuation is not enough
      expect(heardHeading('We had to prolong')).to.equal(null)
      // tokens leave the word alone unless asked
      expect(tokens('Prolong. Christmas')).to.deep.equal(['prolong', 'christmas'])
      expect(tokens('Prolong. Christmas', { garbledHeadings: true })).to.deep.equal(['prologue', 'christmas'])
      // not a chapter heading
      expect(assessSpeech('Chapter 1', ruinBefore, 'Prolong. Christmas morning.')).to.include({ heading: false })
      // a title that has the word itself is matched as written
      expect(assessSpeech('Prolong the Night', 'the end.', 'Prolong, the night. She ran.')).to.include({ heading: true, heard: null })
      expect(heardHeading('Prolong, the night.', { garbled: false })).to.equal(null)
    })

    it('a garbled heading word late in the before clip is LATE, as the real word is', () => {
      expect(assessSpeech('Prologue', 'middle of nowhere. Prolong.', 'Christmas morning. Polly took another long drink')).to.include({ heading: false, late: true })
    })
  })

  describe('no false heading from looser matching (verifier review of fix/heading-matcher)', () => {
    it('never hears a name in a common word of a near sound', () => {
      const pairs = [
        ['cat', 'kate'],
        ['pet', 'pete'],
        ['black', 'blake'],
        ['hop', 'hope'],
        ['rows', 'rose'],
        ['pole', 'paul'],
        ['poll', 'paul'],
        ['pal', 'paul'],
        ['grease', 'grace'],
        ['wad', 'wade'],
        ['sag', 'sage'],
        ['jake', 'jack'],
        ['clod', 'claude'],
        ['mod', 'maud'],
        ['thighs', 'this'],
        ['god', 'good'],
        ['meet', 'met'],
        ['banned', 'band'],
        ['ads', 'odds'],
        ['amy', 'emmie'],
        ['avenue', 'even'],
        ['shouts', 'sheets'],
        ['daniel', 'denial'],
        // the verifiers' review of fix/heading-matcher (phonetic fuzz): [heard, title word]
        ['cat', 'kate'],
        ['black', 'blake'],
        ['rows', 'rose'],
        ['pole', 'paul'],
        ['grease', 'grace'],
        ['january', 'jane'],
        ['july', 'julie'],
        ['down', 'don'],
        ['dawn', 'dan'],
        ['jesus', 'jesse'],
        ['garden', 'gordon'],
        ['palace', 'police'],
        ['morton', 'martin'],
        ['pester', 'pastor']
      ]
      for (const [heard, want] of pairs) expect(tokenMatch(heard, want), `${heard} / ${want}`).to.equal(false)
    })

    it('never matches a month, full or shortened, with a name', () => {
      for (const heard of ['January', 'Jan.', 'jan']) {
        const [h] = tokens(heard)
        expect(tokenMatch(h, tokens('Jane')[0]), heard).to.equal(false)
      }
      expect(tokenMatch(tokens('Julie')[0], tokens('July')[0])).to.equal(false)
      // a month on either side, heard or in the title
      for (const [heard, want] of [
        ['july', 'julie'],
        ['julie', 'july'],
        ['august', 'augusta'],
        ['augusta', 'august'],
        ['june', 'juno'],
        ['may', 'mae'],
        ['mae', 'may'],
        ['march', 'marcha']
      ]) {
        expect(tokenMatch(heard, want), `${heard} / ${want}`).to.equal(false)
      }
      // an abbreviated month is the month only next to a number: "Jan" the name is not heard in "January"
      expect(tokens('Jan')).to.deep.equal(['jan'])
      expect(tokens('Jan. 5, 2013')).to.deep.equal(['january', '5', '2013'])
      expect(assessSpeech('Jan', 'she said.', 'January came, and with it the snow.').heading).to.equal(false)
      expect(assessSpeech('Dec', 'she said.', 'December was cold that year.').heading).to.equal(false)
      expect(tokens('Dec. 25')).to.deep.equal(tokens('December 25th'))
    })

    it('The Correspondent: "Dec. 25, 2012" is not heard in "December 25, 2013" (every number of the title)', () => {
      const r = assessSpeech('Dec. 25, 2012', 'with love, Sibyl.', 'December 25, 2013. Give Ms. Van Antwerp. Merry Christmas! The lights in your windows always bring...')
      expect(r.heading).to.equal(false)
      expect(assessSpeech('Dec. 25, 2013', 'with love, Sibyl.', 'December 25th, 2013. Doom is Van Antwerp. Merry Christmas.').heading).to.equal(true)
      // the year read at another place than the key: still has to be heard
      expect(assessSpeech('Dec. 25, 2012', '', 'December 25. Merry Christmas! The lights in your windows').heading).to.equal(false)
      // keyAtAll (stop words kept) checks the numbers too
      expect(assessSpeech('1 Year Ago, 2019', '', 'a year ago, 2018. She thinks nothing of him').heading).to.equal(false)
      expect(assessSpeech('1 Year Ago, 2019', '', 'a year ago, 2019. She thinks nothing of him').heading).to.equal(true)
    })

    it('"Chapter 3" is not heard in "At 3. She ran" (the word before the number is no garbled heading word)', () => {
      expect(assessSpeech('Chapter 3', 'and then it was over.', 'At 3. She ran to the door and opened it.').heading).to.equal(false)
      expect(assessSpeech('Chapter 30', 'and then it was over.', 'You After 30. Calvin brought me chicken broth.').heading).to.equal(true)
      expect(assessSpeech('Part 3', 'and then it was over.', 'Art 3. The winter came.').heading).to.equal(true)
    })

    it('an ordinal is its cardinal only in a date ("First Day" is not heard in "One day")', () => {
      const pairs = [
        ['First Day', 'One day, she left the house.'],
        ['Second Chances', 'Two chances were all she had.'],
        ['Day One', 'Day first was hard.'],
        ['The Fifth Season', '5 seasons of rain.'],
        ['The Third Man', 'Three men walked in.']
      ]
      for (const [title, after] of pairs) expect(assessSpeech(title, 'and that was that.', after).heading, `${title} / ${after}`).to.equal(false)
      expect(assessSpeech('Fourth of July', 'and that was that.', '4th of July. The fireworks started at nine.').heading).to.equal(true)
      expect(assessSpeech('First Day', 'and that was that.', 'First day. She left the house early.').heading).to.equal(true)
      // an ordinal number of a longer title has to be heard (two-thirds rule)
      expect(assessSpeech('The Eleventh Avenue Freak-Out', '', 'Twelfth Avenue freak out. On the way to the taxi line').heading).to.equal(false)
    })

    it('an ordinal word right after the heading word is no chapter number ("Chapter Second thoughts")', () => {
      expect(tokens('Chapter Second thoughts')).to.deep.equal(['chapter', 'second', 'thoughts'])
      expect(assessSpeech('Chapter 2', 'and that was that.', 'Chapter Second thoughts are rarely good ones.').heading).to.equal(false)
      expect(tokens('the second of June')).to.deep.equal(['the', '2', 'of', 'june'])
    })

    it('only a split section ("X, Continued", "X (cont.)") has no spoken heading, not a title ending in "Continued"', () => {
      expect(isHeadingExpected('To Be Continued')).to.equal(true)
      expect(isHeadingExpected('Continued')).to.equal(true)
      expect(isHeadingExpected('Part 2: The Other, Continued')).to.equal(false)
      expect(isHeadingExpected('Lucy (cont.)')).to.equal(false)
      expect(isHeadingExpected('The Fall - Continued')).to.equal(false)
    })

    it('never hears a name title in an everyday word of a near sound (assessSpeech)', () => {
      const pairs = [
        ['Kate', 'The cat sat by the window all day.'],
        ['Blake', 'Black coffee, no sugar, she said.'],
        ['Rose', 'Rows of houses lined the street.'],
        ['Paul', 'The pole leaned against the barn.'],
        ['Grace', 'Grease covered the kitchen floor.'],
        ['Jane', 'January was the coldest month.'],
        ['Julie', 'July came with a heat wave.'],
        ['Don', 'Down by the river we waited.'],
        ['Dan', 'Dawn broke over the hills.'],
        ['Jesse', 'Jesus, she said, what a mess.'],
        ['Gordon', 'Garden work kept her busy.'],
        ['Police', 'Palace guards stood at the gate.'],
        ['Martin', 'Morton Street was empty at night.'],
        ['Pastor', 'Pester him all you like.'],
        ['Wells', 'Well, I suppose that settles it.'],
        ['Banks', 'Bank holidays were always quiet.'],
        ['Brooks', 'Brook water ran cold over the stones.'],
        // a short word run together with the next one (adversarial check of the joined-words rule)
        ['Janet', 'Jane. It was late when we got home.'],
        ['Janet', 'Jan. It was late when we got home.'],
        ['Juliet', 'Julie. It was late when we got home.'],
        ['Kent', 'Ken. It was late when we got home.'],
        ['Thad', 'And then the ads was gone, she said.']
      ]
      for (const [title, after] of pairs) expect(assessSpeech(title, 'and that was that.', after).heading, `${title} / ${after}`).to.equal(false)
      // the same titles heard as themselves still count
      expect(assessSpeech('Kate', 'and that was that.', 'Kate. The cat sat by the window.').heading).to.equal(true)
      expect(assessSpeech('Wells', 'and that was that.', 'Wells. I suppose that settles it.').heading).to.equal(true)
    })

    it('a longer title with a word of another first letter in its place is another heading (two-thirds rule)', () => {
      expect(assessSpeech('Sybil Van Antwerp', '', 'Rosalie Van Antwerp, 17 Farnie Road').heading).to.equal(false)
      expect(assessSpeech('Sybil Van Antwerp', '', 'Sibyl Van Antwerp, 17 Farnie Road').heading).to.equal(true)
      expect(assessSpeech('TO: jameswlandy@gmail.com', '', 'to MD Watts the fourth at gmail.com from sibylvanantwork at aol.com date August').heading).to.equal(false)
      expect(assessSpeech('TO: MDWattsIV@gmail.com', '', 'to MD Watts the fourth at gmail.com from sibylvanantwork at aol.com date August').heading).to.equal(true)
      expect(assessSpeech('TO: MDWattsIV@gmail.com', '', 'to James W. Landy at gmail.com from sibylvanantwerp at AOL.com date January 18').heading).to.equal(false)
      expect(assessSpeech('TO: sybilvanantwerp@aol.com', '', 'From Sibyl Van Antwerp at AOL.com, to James W. Landy at gmail.com').heading).to.equal(false)
      expect(assessSpeech('TO: sybilvanantwerp@aol.com', '', '2. Sibylvan Antwerp at AOL.com From Grandma Alice Livingston at Yahoo.com').heading).to.equal(true)
    })

    it('an accented letter does not split a name into a roman numeral ("Lübeck")', () => {
      expect(tokens('Mr. Theodore N. Lübeck')).to.deep.equal(['mr', 'theodore', 'n', 'lubeck'])
      expect(assessSpeech('Mr. Theodore N. Lübeck', 'Regards.', 'Mr. Theodore N. Lubec, 11 Farnie Road, Arnold Maryland').heading).to.equal(true)
    })
  })

  describe('headings read with names, numbers and long titles written differently (heading-matcher-too-strict r2)', () => {
    const heard = (title, after, before = 'and that was the end of it.') => assessSpeech(title, before, after).heading

    it('tokens: thousands separators, numbers written onto a word, hundreds and thousands, a name after a number', () => {
      expect(tokens('2,817 Weeks')).to.deep.equal(['2817', 'weeks'])
      expect(tokens('2817 weeks.')).to.deep.equal(['2817', 'weeks'])
      expect(tokens('1, 2, 3')).to.deep.equal(['1', '2', '3'])
      expect(tokens('Log entry, soul22.')).to.deep.equal(['log', 'entry', 'soul22'])
      expect(tokens('the 1940s, 2nd floor')).to.deep.equal(['the', '1940s', '2th', 'floor'])
      expect(tokens('A Guest for One Hundred Years')).to.deep.equal(['a', 'guest', 'for', '100', 'years'])
      expect(tokens('one hundred and twenty one')).to.deep.equal(['121'])
      expect(tokens('nineteen hundred')).to.deep.equal(['1900'])
      expect(tokens('two thousand twelve')).to.deep.equal(['2012'])
      expect(tokens('three thousand four hundred and five')).to.deep.equal(['3405'])
      // never across clause punctuation
      expect(tokens('One. Hundreds of them')).to.deep.equal(['1', 'hundreds', 'of', 'them'])
      expect(tokens('two thousand. Twelve more')).to.deep.equal(['2000', '12', 'more'])
      // "Chapter 9 - Liv": a name after the number, not the numeral 54
      expect(tokens('Chapter 9 - Liv')).to.deep.equal(['chapter', '9', 'liv'])
      expect(tokens('Chapter XII')).to.deep.equal(['chapter', '12'])
      expect(tokens('Part IV')).to.deep.equal(['part', '4'])
    })

    it('hears the real headings of the affected books', () => {
      const cases = [
        ['You Killed Me First', 'Chapter 9 - Liv', 'Chapter 9 Live Anudge Brandon in the ribs with just enough elbow force'],
        ['You Killed Me First', 'Chapter 19 - Liv', 'CHAPTER 19 LIVE Brandon and the kids are in this snoke when I return home.'],
        ['Home is Where the Bodies Are', '32: Lora', '32 Laura December 16th 1999'],
        ['Iona Iverson', 'Emmie', 'Emmy. Emmy was feeling far too shaky to go straight to the office, so'],
        ['Iona Iverson', 'Emmie', 'ME 805 Hampton Court to Waterloo ME missed Toby'],
        ['Iona Iverson', 'Emmie', 'M .E. 808. Thamesditten to Waterloo M .E. took the pie out of the oven'],
        ["Memory's Legion", 'Auberon', 'Oberon. The old man leaned back in his chair, ran his tongue over his teeth'],
        ['The Correspondent', 'Sybil Vanantwerp', 'Sibyl Van Antwerp 17 Farnie Road Arnold Marland 2-1-0-1-2'],
        ['The Correspondent', 'Sybil Van Antwerp Stone', 'Sibylvan Antwerpstorn, 17 Farenty Road, Arnold, Maryland, 2-1-0-1-2'],
        ['Witchcraft for Wayward Girls', '2,817 Weeks', '2817 weeks. Baby is 54 years old this week.'],
        ['Heart of Glass', 'Criminal Confessions, Season 7: The Carnival Killer: Episode 1', 'Criminal Confessions. Season 7.'],
        ['The Frozen River', "Pollard's Tavern: Friday, March 5", 'Hollards Tavern Friday, March 5 James Wall gives Brutus a longing glance'],
        ['The Island of Sea Women', 'A Guest for One Hundred Years', 'a guest for 100 years. 1972 to 1975. Sit, sit!'],
        ['The Martian', 'Log Entry: Sol 10', "Log entry, Solten. Well, I've done three EVAs and haven't found any hint"],
        ['The Martian', 'Log Entry: Sol 22', 'Log entry, soul22. Wow, things really came along.'],
        ['The Martian', 'Log Entry: Sol 32', 'Chapter 4. Log Entry, Soul32. So, I ran into a bunch of problems with my water plan.'],
        ['The Martian', 'Audio Log Transcript: Sol 119 (5)', "Audio log transcript, soul one nineteen, five. It's been fifteen minutes"],
        ['The Martian', 'Audio Log Transcript: Sol 119 (6)', 'Audio log transcript, Sol 1196. Cutting the arm off suit was easy'],
        ['The Martian', 'Log Entry: Sol 498 (2)', "Log entry, sole 4982. I had an EVA and things aren't too bad."],
        ['Leviathan Falls', 'Interlude 1 - The Dreamer', 'Interlude the dreamer, the dreamer dreams, and her dream carries her and hers.'],
        ['Leviathan Falls', 'Interlude 5 - The Dreamers', 'Interlude. The Dreamers. The Dreamer Dreams. And his dream is unlike...']
      ]
      for (const [book, title, after] of cases) expect(heard(title, after), `${book}: ${title} <- ${after}`).to.equal(true)
    })

    it('still keeps other headings, other numbers and prose apart', () => {
      const cases = [
        // numbers stay exact: another sol, digits that do not write the number, numbers split by a full stop
        ['Log Entry: Sol 196', 'Log entry, Soul 1996. I fucked up.'],
        ['Audio Log Transcript: Sol 119 (7)', 'Audio log transcript, soul197. Okay I have been thinking some more.'],
        ['Log Entry: Sol 10', 'Log entry, Soltwelve. Well, I have done three EVAs.'],
        ['Log Entry: Sol 10', 'Log entry, often. Well, I have done three EVAs.'],
        ['Chapter 23', 'Chapter 2. 3 days later she was gone.'],
        ['Dec. 25, 2012', 'December 25, 2013. Give Ms. Van Antwerp. Merry Christmas!'],
        // another index number read after the heading word is another interlude
        ['Interlude 1 - The Dreamer', 'Interlude 2, the dreamer. The dreamer dreams.'],
        ['Interlude 1 - The Dreamer', 'Interlude. The sleeper wakes and walks away.'],
        // a title read only in part: not when the clip goes on with other words, nor a letter cut before its date
        ['Criminal Confessions, Season 7: The Carnival Killer: Episode 1', 'Criminal Confessions. Season 7. She walked into the station that night.'],
        ['Criminal Confessions, Season 7: The Carnival Killer: Episode 1', 'Criminal Confessions. Season 8.'],
        ['Letter from Mom: June 3, 2012', 'Letter from Mom.'],
        // one letter off only in long words, never a short one
        ['Bell Tavern: Friday, March 5', 'Hell Tavern, Friday, March 5'],
        // capital letters that say no title word, and the pronoun
        ['Emmie', 'Me. It was late when we got home.'],
        ['Okay', 'OK then, let us go.'],
        ['Teva', 'TV was on all night.'],
        // common words one normalised letter from a name
        ['Blake', 'Black coffee, no sugar, she said.'],
        ['Grace', 'Grease on his hands again.'],
        ['Gordon', 'The garden was quiet.'],
        ['Pastor', 'Pester him all you like.']
      ]
      for (const [title, after] of cases) expect(heard(title, after), `${title} <- ${after}`).to.equal(false)
    })
  })

  describe('createVerifier', () => {
    const timeline = [
      { index: 0, path: '/books/A/1.mp3', offset: 0, duration: 1000 },
      { index: 1, path: '/books/A/2.mp3', offset: 1000, duration: 1000 }
    ]
    const mapped = [
      { path: 'A/1.mp3', offset: 0, duration: 1000 },
      { path: 'A/2.mp3', offset: 1000, duration: 1000 }
    ]

    function proposal(index, proposedStart, reason = 'nearest-longest-pause') {
      return { index, originalStart: proposedStart, proposedStart, reason, confidence: 'high', pause: null }
    }

    function fakeClient(transcripts = {}) {
      return {
        mapFiles: sinon.spy(() => mapped),
        verify: sinon.spy(async ({ starts }) => ({ model: 'base.en', results: starts.map((start) => ({ start, before: transcripts[start]?.[0] ?? 'end.', after: transcripts[start]?.[1] ?? 'Chapter something.' })) }))
      }
    }

    beforeEach(() => {
      sinon.stub(Logger, 'warn')
    })

    afterEach(() => {
      sinon.restore()
    })

    it('checks proposed starts, fills speech and lowers confidence only for LATE/EARLY', async () => {
      const client = fakeClient({
        500.5: ['the end.', 'Chapter one. Hello.'],
        1500.25: ['the end. Chapter two.', 'Hello there friend.'],
        1800: ['quiet', 'and then a long time passed before Chapter three. Rain.']
      })
      const titles = ['Intro', 'Chapter 1', 'Chapter 2', 'Chapter 3']
      const verifier = createVerifier({ titles, client, skipReasons: new Set(['not-requested']) })
      const proposals = [proposal(0, 0, 'first-chapter'), proposal(1, 500.5), proposal(2, 1500.25), proposal(3, 1800)]
      const { verdicts, warnings } = await verifier.verify({ proposals, timeline })

      expect(client.verify.calledOnce).to.equal(true)
      expect(client.verify.firstCall.args[0]).to.include({ beforeSec: 8, afterSec: 10 })
      expect(client.verify.firstCall.args[0].files).to.deep.equal(mapped)
      expect(client.verify.firstCall.args[0].starts).to.deep.equal([500.5, 1500.25, 1800])
      expect(warnings).to.deep.equal([])
      expect(verdicts).to.have.length(3)
      expect(verdicts[0]).to.deep.equal({ index: 1, speech: { before: 'the end.', after: 'Chapter one. Hello.', heading: true, late: false, early: false, heard: 'Chapter 1', expected: true } })
      expect(verdicts[1]).to.include({ index: 2, confidence: 'low' })
      expect(verdicts[1].speech).to.include({ late: true, early: false })
      expect(verdicts[2]).to.include({ index: 3, confidence: 'low' })
      expect(verdicts[2].speech).to.include({ late: false, early: true })
      for (const v of verdicts) expect(v).to.not.have.any.keys('proposedStart', 'start')
    })

    it('skips the first chapter, starts under 1 s and skipped reasons', async () => {
      const client = fakeClient()
      const verifier = createVerifier({ titles: [], client, skipReasons: new Set(['not-requested', 'not-analysed']) })
      const { verdicts } = await verifier.verify({ proposals: [proposal(0, 0), proposal(1, 0.5), proposal(2, 100, 'not-requested'), proposal(3, 200, 'not-analysed')], timeline })
      expect(verdicts).to.deep.equal([])
      expect(client.verify.called).to.equal(false)
      expect(client.mapFiles.called).to.equal(false)
    })

    it('batches requests and bounds the number of checked starts', async () => {
      const client = fakeClient()
      const n = chapterbotSpeech.MAX_VERIFY_STARTS + 5
      const proposals = Array.from({ length: n + 1 }, (_, i) => proposal(i, i * 10))
      const { verdicts, warnings } = await createVerifier({ titles: [], client }).verify({ proposals, timeline })
      expect(client.verify.callCount).to.equal(Math.ceil(chapterbotSpeech.MAX_VERIFY_STARTS / chapterbotSpeech.BATCH_SIZE))
      for (const call of client.verify.getCalls()) expect(call.args[0].starts.length).to.be.at.most(chapterbotSpeech.BATCH_SIZE)
      expect(verdicts).to.have.length(chapterbotSpeech.MAX_VERIFY_STARTS)
      expect(warnings).to.have.length(1)
      expect(warnings[0]).to.include('5 not checked')
    })

    it('takes a smaller or larger start limit and a longer deadline (auto pipeline chunks)', async () => {
      const client = fakeClient()
      const proposals = Array.from({ length: 31 }, (_, i) => proposal(i, i * 10))
      const small = await createVerifier({ titles: [], client, maxStarts: 3 }).verify({ proposals, timeline })
      expect(small.verdicts).to.have.length(3)
      expect(small.warnings[0]).to.include('limited to 3 chapters per request: 27 not checked')

      let t = 0
      const now = () => t
      const big = createVerifier({ titles: [], client: fakeClient(), now, deadlineMs: 10 * 60 * 1000, maxStarts: 30 })
      // far past the HTTP budget of 55 s: the pipeline deadline still has room
      t = 120000
      const result = await big.verify({ proposals, timeline })
      expect(result.verdicts).to.have.length(30)
      expect(result.warnings).to.deep.equal([])
    })

    it('sizes batches to the time left and stops inside the budget', async () => {
      const client = fakeClient()
      let t = 0
      const now = () => t
      client.verify = sinon.spy(async ({ starts }) => {
        t += 20000
        return { results: starts.map((start) => ({ start, before: '', after: '' })) }
      })
      const verifier = createVerifier({ titles: [], client, now, deadlineMs: 55000 })
      const proposals = Array.from({ length: 16 }, (_, i) => proposal(i, i * 10))
      const { verdicts, warnings } = await verifier.verify({ proposals, timeline })
      // 55 s left: 5 starts; 35 s: 5; 15 s: 4 (fits 4 x 3 s + 2 s); then nothing fits
      expect(client.verify.getCalls().map((c) => c.args[0].starts.length)).to.deep.equal([5, 5, 4])
      expect(client.verify.getCalls().map((c) => c.args[0].timeoutMs)).to.deep.equal([55000, 35000, 15000])
      expect(verdicts).to.have.length(14)
      expect(warnings).to.deep.equal(['Speech check time limit reached: 1 chapters not checked. Resend with "indexes" set to them to check them.'])
    })

    it('counts the time the snap took before verify against the same budget', async () => {
      const client = fakeClient()
      let t = 0
      const now = () => t
      client.verify = sinon.spy(async ({ starts }) => {
        t += 3000
        return { results: starts.map((start) => ({ start, before: '', after: '' })) }
      })
      const verifier = createVerifier({ titles: [], client, now, deadlineMs: 55000 })
      t = 50000 // the silence snap ran for 50 s
      const proposals = Array.from({ length: 4 }, (_, i) => proposal(i, i * 10))
      const { verdicts, warnings } = await verifier.verify({ proposals, timeline })
      expect(client.verify.calledOnce).to.equal(true)
      expect(client.verify.firstCall.args[0].starts).to.have.length(1)
      expect(client.verify.firstCall.args[0].timeoutMs).to.equal(5000)
      expect(verdicts).to.have.length(1)
      expect(warnings[0]).to.include('2 chapters not checked')

      t = 54000
      const late = createVerifier({ titles: [], client: fakeClient(), now, deadlineMs: 1000 })
      t = 56000
      const outcome = await late.verify({ proposals, timeline })
      expect(outcome.verdicts).to.deep.equal([])
      expect(outcome.warnings[0]).to.include('3 chapters not checked')
    })

    it('reports a batch that hits the time limit as not checked', async () => {
      const client = fakeClient()
      client.verify = sinon.spy(async () => {
        throw new ChapterbotError('timeout', 'Chapterbot POST /v1/verify timed out after 55000 ms')
      })
      const { verdicts, warnings } = await createVerifier({ titles: [], client }).verify({ proposals: [proposal(0, 0), proposal(1, 10), proposal(2, 20)], timeline })
      expect(verdicts).to.deep.equal([])
      expect(warnings).to.deep.equal(['Speech check time limit reached: 2 chapters not checked. Resend with "indexes" set to them to check them.'])
    })

    it('turns sidecar failures into a warning and leaves speech empty', async () => {
      const client = fakeClient()
      client.verify = sinon.spy(async () => {
        throw new ChapterbotError('http_error', 'Chapterbot POST /v1/verify returned 503 (busy)', { status: 503 })
      })
      const { verdicts, warnings } = await createVerifier({ titles: [], client }).verify({ proposals: [proposal(0, 0), proposal(1, 10)], timeline })
      expect(verdicts).to.deep.equal([])
      expect(warnings).to.deep.equal(['Speech check skipped: chapterbot is busy, 1 chapters not checked, try again later'])
    })

    it('never sends anything when a file is outside the path map', async () => {
      const client = fakeClient()
      client.mapFiles = sinon.spy(() => {
        throw new ChapterbotError('path_unmapped', 'File is outside every CHAPTERBOT_PATH_MAP prefix')
      })
      const { verdicts, warnings } = await createVerifier({ titles: [], client }).verify({ proposals: [proposal(0, 0), proposal(1, 10)], timeline })
      expect(client.verify.called).to.equal(false)
      expect(verdicts).to.deep.equal([])
      expect(warnings[0]).to.include('outside the configured chapterbot path map')
    })
  })

  describe('a section shorter than its after clip (sectionSpeech)', () => {
    // real clips from the library sweep: each start's verdict as assessSpeech gave it
    const row = (index, start, title, before, after) => ({ index, start, title, speech: assessSpeech(title, before, after) })
    const margo = () => [
      { index: 0, start: 0, title: 'Opening Credits', speech: null },
      row(1, 40.634, 'Dedication', '', 'for you. Chapter 1 You are about to begin listening to a new book.'),
      row(2, 44.929, 'Chapter One', 'For you.', 'Chapter 1 You are about to begin listening to a new book and to be honest you are a little tense the beginning of a novel'),
      row(3, 1701.185, 'Chapter Two', 'dream, the dark frozen ice of reality splintering around us.', 'Chapter 2 Mark had two kids a four-year-old named Lizzie and a seven-year-old named Max But he hardly ever')
    ]

    it("cuts a four second Dedication at the next chapter's speech (Margo's Got Money Troubles)", () => {
      const rows = margo()
      expect(rows[1].speech).to.include({ heard: 'Chapter 1', heading: false, expected: false })
      const cut = chapterbotSpeech.sectionSpeech(rows)
      expect([...cut.keys()]).to.deep.equal([1])
      expect(cut.get(1)).to.include({ after: 'for you.', heard: null, heading: false, expected: false, late: false, early: false, sectionCut: 2 })
      expect(cut.get(1).afterClip).to.equal('for you. Chapter 1 You are about to begin listening to a new book.')
    })

    it("cuts a Dedication before a part heading too (The Goldfinch: 'For mother, for Claude. Part 1.')", () => {
      const cut = chapterbotSpeech.sectionSpeech([row(1, 20, 'Dedication', 'Written by Donna Tartt. Read by David Pitou.', 'For mother, for Claude. Part 1. The Absurd.'), row(2, 25.93, 'Part I', 'For Mother, for Claude.', 'Part 1. The Absurd does not liberate. It binds. Albert Camus.')])
      expect(cut.get(1)).to.include({ after: 'For mother, for Claude.', heard: null })
    })

    it("keeps a start whose own heading is not in its own speech unconfirmed (The Green Mile 'Part Two' mid-sentence)", () => {
      const rows = [row(11, 7839.522, 'Part Two', 'Neither of us ever took part in another execution. John Coffey', 'was the last. Chapter 1. The nursing home where I am crossing my last'), row(12, 7845.521, 'Chapter 1', 'execution. John Coffee was the last.', 'Chapter 1 The nursing home where I am crossing my last bunch of teas and dotting my last mess of eyes is called')]
      const cut = chapterbotSpeech.sectionSpeech(rows)
      expect(cut.get(11)).to.include({ after: 'was the last.', heard: null, heading: false, expected: true })
    })

    it('leaves a section as long as its clip, or longer, alone', () => {
      const rows = margo()
      rows[2] = { ...rows[2], start: 40.634 + 12 }
      expect(chapterbotSpeech.sectionSpeech(rows).size).to.equal(0)
    })

    it('leaves the heading alone when the next start does not hear it itself, or is LATE or EARLY', () => {
      const other = margo()
      other[2] = row(2, 44.929, 'Chapter One', 'For you.', 'You are about to begin listening to a new book and to be honest you are a little tense')
      expect(chapterbotSpeech.sectionSpeech(other).size).to.equal(0)
      const late = margo()
      late[2] = { ...late[2], speech: { ...late[2].speech, late: true } }
      expect(chapterbotSpeech.sectionSpeech(late).size).to.equal(0)
    })

    it("leaves the heading alone when the next start's opening words are not in the clip", () => {
      const rows = margo()
      rows[2] = row(2, 44.929, 'Chapter One', 'For you.', 'Chapter 1 Mark had two kids, a four-year-old named Lizzie')
      expect(chapterbotSpeech.sectionSpeech(rows).size).to.equal(0)
    })

    it('leaves a start that hears its own heading, or nothing, alone', () => {
      const rows = [row(1, 10, 'Chapter 1', 'the end of the dedication.', 'Chapter 1 It was a cold day. Chapter 2 Another'), row(2, 15, 'Chapter 2', 'a cold day.', 'Chapter 2 Another day went by and nobody came')]
      expect(chapterbotSpeech.sectionSpeech(rows).size).to.equal(0)
      expect(chapterbotSpeech.sectionSpeech([{ index: 1, start: 10, title: 'Dedication', speech: null }, row(2, 14, 'Chapter 1', 'for you.', 'Chapter 1 It was a cold day')]).size).to.equal(0)
    })

    it('leaves a clip that is all the next chapter alone (no own words before it)', () => {
      const rows = [row(1, 40, 'Dedication', 'Opening credits end.', 'Chapter 1 You are about to begin listening to a new book.'), row(2, 41, 'Chapter One', 'Opening credits end.', 'Chapter 1 You are about to begin listening to a new book and to be honest')]
      expect(chapterbotSpeech.sectionSpeech(rows).size).to.equal(0)
    })
  })
})
