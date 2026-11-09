const { expect } = require('chai')

const { scoreCandidate, pickMatch, titleVariants, itemForScoring, regionForLocale, fileRegionOf, isBlurbSubtitle, searchTitleFor, isOtherBook, isSameBookOtherRuntime, storesForLanguage, otherEditionOf, languageName, expectedLanguage } = require('../../../../server/utils/autoPipeline/matchScore')

// Dungeon Crawler Carl, book 1: about 13 h 40 min
const DCC_MIN = 820

function item(overrides = {}) {
  return {
    title: 'Dungeon Crawler Carl 01 - Dungeon Crawler Carl',
    subtitle: '',
    authors: ['Matt Dinniman'],
    narrators: ['Jeff Hays'],
    durationSec: DCC_MIN * 60,
    series: [],
    ...overrides
  }
}

function candidate(overrides = {}) {
  return {
    title: 'Dungeon Crawler Carl',
    subtitle: 'A LitRPG/Gamelit Adventure',
    author: 'Matt Dinniman',
    narrator: 'Jeff Hays',
    duration: DCC_MIN,
    series: [{ series: 'Dungeon Crawler Carl', sequence: '1' }],
    asin: 'B08BX5HZ5M',
    cover: null,
    ...overrides
  }
}

describe('autoPipeline matchScore', () => {
  describe('titleVariants', () => {
    it('strips series prefixes, list indexes and book numbers', () => {
      expect(titleVariants("Dungeon Crawler Carl 02 - Carl's Doomsday Scenario", ['Dungeon Crawler Carl'])).to.include("Carl's Doomsday Scenario")
      expect(titleVariants('Black Ice (Book 3)', [])).to.include('Black Ice')
      expect(titleVariants('The Gate, Book 2', [])).to.include('The Gate')
      expect(titleVariants('01 - The Hobbit', [])).to.include('The Hobbit')
      expect(titleVariants('Mistborn #1 - The Final Empire', ['Mistborn'])).to.include('The Final Empire')
      expect(titleVariants('The Final Empire (Mistborn, Book 1)', ['Mistborn'])).to.include('The Final Empire')
    })

    it('never produces an empty variant when the title is the series name', () => {
      const variants = titleVariants('Dungeon Crawler Carl', ['Dungeon Crawler Carl'])
      expect(variants[0]).to.equal('Dungeon Crawler Carl')
      expect(variants.every((v) => v.length > 0)).to.equal(true)
    })
  })

  describe('scoreCandidate', () => {
    it('scores the same book and edition 100 % even with a decorated folder title', () => {
      const s = scoreCandidate(item(), candidate())
      expect(s.confidence).to.equal(100)
      expect(s.caps).to.deep.equal([])
      expect(s.components).to.include({ title: 1, author: 1, duration: 1, narrator: 1 })
      expect(s.components.series).to.equal(null) // the item has no series yet
    })

    it('scores a later book through its series prefix', () => {
      const s = scoreCandidate(item({ title: "Dungeon Crawler Carl 02 - Carl's Doomsday Scenario", durationSec: 900 * 60 }), candidate({ title: "Carl's Doomsday Scenario", duration: 901, asin: 'B08V8B2CGV', series: [{ series: 'Dungeon Crawler Carl', sequence: '2' }] }))
      expect(s.components.title).to.equal(1)
      expect(s.confidence).to.be.at.least(95)
    })

    it('uses "title: subtitle" on both sides', () => {
      const s = scoreCandidate(item({ title: 'Dungeon Crawler Carl', subtitle: 'A LitRPG/Gamelit Adventure' }), candidate())
      expect(s.components.title).to.equal(1)
    })

    it('duration: full score within max(2 min, 1 %), falling to 0 at 10 %', () => {
      expect(scoreCandidate(item(), candidate({ duration: DCC_MIN + 8 })).components.duration).to.equal(1) // 8 < 8.2 (1 %)
      const mid = scoreCandidate(item(), candidate({ duration: DCC_MIN + 45 })).components.duration
      expect(mid).to.be.above(0).and.below(1)
      expect(scoreCandidate(item(), candidate({ duration: DCC_MIN + 90 })).components.duration).to.equal(0)
      // short book: the 2 minute floor applies
      expect(scoreCandidate(item({ durationSec: 60 * 60 }), candidate({ duration: 61.5 })).components.duration).to.equal(1)
    })

    it('caps a wrong title at 60 even when everything else matches', () => {
      const s = scoreCandidate(item(), candidate({ title: 'The Eye of the World', subtitle: null, series: null }))
      expect(s.components.title).to.be.below(0.75)
      expect(s.confidence).to.be.at.most(60)
      expect(s.caps).to.include('title')
    })

    it('caps a wrong author at 60', () => {
      const s = scoreCandidate(item(), candidate({ author: 'Brandon Sanderson' }))
      expect(s.confidence).to.be.at.most(60)
      expect(s.caps).to.include('author')
    })

    it('caps another edition (duration off by more than 15 %) at 70', () => {
      const s = scoreCandidate(item(), candidate({ duration: DCC_MIN * 0.5 }))
      expect(s.confidence).to.be.at.most(70)
      expect(s.caps).to.include('duration')
    })

    it('caps at 80 when fewer than two of author and duration are known', () => {
      const noDuration = scoreCandidate(item(), candidate({ duration: 0 }))
      expect(noDuration.components.duration).to.equal(null)
      expect(noDuration.confidence).to.equal(80)
      const noAuthor = scoreCandidate(item({ authors: [] }), candidate())
      expect(noAuthor.confidence).to.equal(80)
      expect(noAuthor.caps).to.deep.equal(['evidence'])
    })

    it('narrator separates re-recorded editions', () => {
      const same = scoreCandidate(item(), candidate())
      const other = scoreCandidate(item(), candidate({ narrator: 'Someone Else Entirely', asin: 'B0OTHER001' }))
      expect(other.components.narrator).to.be.below(0.5)
      expect(other.confidence).to.be.below(same.confidence)
    })

    it('series: 1 for the same sequence, 0 for another sequence, null when unknown', () => {
      const withSeries = item({ series: [{ name: 'Dungeon Crawler Carl', sequence: '1' }] })
      expect(scoreCandidate(withSeries, candidate()).components.series).to.equal(1)
      expect(scoreCandidate(withSeries, candidate({ series: [{ series: 'Dungeon Crawler Carl', sequence: '2' }] })).components.series).to.equal(0)
      expect(scoreCandidate(withSeries, candidate({ series: [{ series: 'Wheel of Time', sequence: '1' }] })).components.series).to.equal(null)
      expect(scoreCandidate(item({ series: [{ name: 'DCC', sequence: '1.0' }] }), candidate({ series: [{ series: 'DCC', sequence: '1' }] })).components.series).to.equal(1)
    })

    it('a book number the candidate does not have caps at 70: the next book of a series is not this one', () => {
      // a folder named for book 2, Audible's book 1 has almost the same title, author, narrator and length
      const s = scoreCandidate(item({ title: 'Dungeon Crawler Carl 02' }), candidate())
      expect(s.caps).to.include('number')
      expect(s.confidence).to.be.at.most(70)
      expect(scoreCandidate(item({ title: 'Dungeon Crawler Carl 02' }), candidate({ series: [{ series: 'Dungeon Crawler Carl', sequence: '2' }] })).caps).to.not.include('number')
      expect(scoreCandidate(item({ title: 'Black Ice (Book 3)' }), candidate({ title: 'Black Ice', series: [{ series: 'Ice', sequence: '3' }] })).caps).to.not.include('number')
      // numbers that are part of the title, and years, are fine
      expect(scoreCandidate(item({ title: 'Catch-22' }), candidate({ title: 'Catch-22', series: null })).caps).to.not.include('number')
      expect(scoreCandidate(item({ title: '1984' }), candidate({ title: '1984', series: null })).caps).to.not.include('number')
    })

    it('the same series with another position caps at 60', () => {
      const s = scoreCandidate(item({ title: 'Dungeon Crawler Carl', series: [{ name: 'Dungeon Crawler Carl', sequence: '2' }] }), candidate())
      expect(s.components.series).to.equal(0)
      expect(s.caps).to.include('series')
      expect(s.confidence).to.be.at.most(60)
    })

    it('handles missing fields without throwing', () => {
      const s = scoreCandidate({ title: 'X', authors: [], narrators: [], durationSec: null, series: [] }, { title: null })
      expect(s.confidence).to.be.at.most(60)
      expect(s.asin).to.equal(null)
    })
  })

  describe('pickMatch', () => {
    it('matches the best candidate at or above the threshold', () => {
      const decision = pickMatch(item(), [candidate({ asin: 'B0WRONG001', title: 'Something Else', author: 'Other Person' }), candidate()], 95)
      expect(decision.result).to.equal('matched')
      expect(decision.asin).to.equal('B08BX5HZ5M')
      expect(decision.confidence).to.equal(100)
      expect(decision.candidate.asin).to.equal('B08BX5HZ5M')
      expect(decision.candidates).to.have.length(2)
      expect(decision.candidates[0].asin).to.equal('B08BX5HZ5M')
    })

    it('needs review below the threshold and keeps the top 3', () => {
      const pool = [1, 2, 3, 4].map((n) => candidate({ asin: `B0LOW00000${n}`, author: 'Other Person' }))
      const decision = pickMatch(item(), pool, 95)
      expect(decision).to.include({ result: 'needs-review', reason: 'low-confidence' })
      expect(decision.candidate).to.equal(null)
      expect(decision.candidates).to.have.length(3)
    })

    it('needs review when a second edition with another ASIN comes within 3 points', () => {
      // same book, another narrator: both 95 % or more and close together
      const a = candidate({ asin: 'B0EDITION1' })
      const b = candidate({ asin: 'B0EDITION2', narrator: 'Jeff Hays, Other Voice' })
      const decision = pickMatch(item({ narrators: [] }), [a, b], 95)
      expect(decision).to.include({ result: 'needs-review', reason: 'ambiguous' })
    })

    it('the same ASIN twice is not ambiguous', () => {
      const decision = pickMatch(item(), [candidate(), candidate()], 95)
      expect(decision.result).to.equal('matched')
    })

    it('no candidates (or none with an ASIN) is needs-review: no-match', () => {
      expect(pickMatch(item(), [], 95)).to.include({ result: 'needs-review', reason: 'no-match' })
      expect(pickMatch(item(), [candidate({ asin: null })], 95)).to.include({ result: 'needs-review', reason: 'no-match' })
      expect(pickMatch(item(), null, 95)).to.include({ result: 'needs-review', reason: 'no-match' })
    })

    it('only scores the first 5 search results', () => {
      const pool = [1, 2, 3, 4, 5].map((n) => candidate({ asin: `B0WRONG00${n}`, title: 'Unrelated Book', author: 'Other Person' }))
      pool.push(candidate())
      expect(pickMatch(item(), pool, 95).result).to.equal('needs-review')
    })

    it('respects the configured threshold', () => {
      const c = candidate({ duration: 0 }) // capped at 80
      expect(pickMatch(item(), [c], 95).result).to.equal('needs-review')
      expect(pickMatch(item(), [c], 80).result).to.equal('matched')
    })
  })

  it('itemForScoring reads an expanded library item', () => {
    const li = {
      media: {
        title: 'Black Ice',
        subtitle: null,
        authors: [{ name: 'A. Writer' }],
        narrators: ['Jo Reader'],
        duration: 3600,
        series: [{ name: 'Ice', bookSeries: { sequence: '3' } }],
        language: 'eng'
      }
    }
    expect(itemForScoring(li)).to.deep.equal({ title: 'Black Ice', subtitle: '', authors: ['A. Writer'], narrators: ['Jo Reader'], durationSec: 3600, series: [{ name: 'Ice', sequence: '3' }], language: 'english' })
  })

  it('itemForScoring uses the measured length of MP3s without a seek header', () => {
    const mp3 = { codec: 'mp3', duration: 1800, mp3SeekIndex: 'none', metadata: { size: 1, mtimeMs: 2 }, mp3Measured: { duration: 1890, size: 1, mtimeMs: 2 } }
    const li = { media: { title: 'Black Ice', duration: 3600, includedAudioFiles: [mp3, { ...mp3, mp3SeekIndex: 'xing' }] } }
    expect(itemForScoring(li).durationSec).to.equal(3690)
  })
})

describe('autoPipeline matchScore fallbacks', () => {
  it('regionForLocale maps AUDIBLE_LOCALE values and locale codes to audnexus regions', () => {
    expect(regionForLocale('india')).to.equal('in')
    expect(regionForLocale('UK')).to.equal('uk')
    expect(regionForLocale('en_IN')).to.equal('in')
    expect(regionForLocale('en-GB')).to.equal('uk')
    expect(regionForLocale('fr_CA')).to.equal('ca')
    expect(regionForLocale('germany')).to.equal('de')
    expect(regionForLocale('Australia')).to.equal('au')
    expect(regionForLocale('narnia')).to.equal(null)
    expect(regionForLocale('')).to.equal(null)
    expect(regionForLocale(null)).to.equal(null)
  })

  it('fileRegionOf reads the first audio file that names a locale', () => {
    const li = { media: { includedAudioFiles: [{ metaTags: {} }, { metaTags: { tagAudibleLocale: 'india' } }] } }
    expect(fileRegionOf(li)).to.equal('in')
    expect(fileRegionOf({ media: { includedAudioFiles: [{ metaTags: {} }] } })).to.equal(null)
    expect(fileRegionOf({})).to.equal(null)
  })

  it('isBlurbSubtitle tells marketing lines from subtitles', () => {
    expect(isBlurbSubtitle('The spellbinding sequel to The Knight and the Moth from multi-million-copy bestseller Rachel Gillig')).to.equal(true)
    expect(isBlurbSubtitle('From the author of The Silent Patient')).to.equal(true)
    expect(isBlurbSubtitle('The instant #1 Sunday Times bestseller')).to.equal(true)
    expect(isBlurbSubtitle('A LitRPG/Gamelit Adventure')).to.equal(false)
    expect(isBlurbSubtitle('A Novel')).to.equal(false)
    expect(isBlurbSubtitle('Stonewater Kingdom, Book 2')).to.equal(false)
    expect(isBlurbSubtitle('')).to.equal(false)
    expect(isBlurbSubtitle(null)).to.equal(false)
  })

  it('searchTitleFor drops (Unabridged), bracketed series tails and numbered series prefixes', () => {
    const t = (title, series = []) => searchTitleFor(item({ title, series }))
    expect(t('The Knave and the Moon (Unabridged)')).to.equal('The Knave and the Moon')
    expect(t('The Knave and the Moon [Unabridged]')).to.equal('The Knave and the Moon')
    expect(t('Black Ice (Book 3)')).to.equal('Black Ice')
    expect(t('Red Rising (Red Rising Saga, #1)')).to.equal('Red Rising')
    expect(t("Dungeon Crawler Carl 01 - Carl's Doomsday Scenario")).to.equal("Carl's Doomsday Scenario")
    expect(t('Book 6 - The Eye of the Bedlam Bride')).to.equal('The Eye of the Bedlam Bride')
    // titles that are not decorated stay as they are
    expect(t("Harry Potter and the Philosopher's Stone", [{ name: 'Harry Potter', sequence: '1' }])).to.equal("Harry Potter and the Philosopher's Stone")
    expect(t('1984')).to.equal('1984')
    expect(t('The Knave and the Moon')).to.equal('The Knave and the Moon')
  })

  it('a blurb in the item subtitle does not lower the title score', () => {
    const knave = item({ title: 'The Knave and the Moon', subtitle: 'The spellbinding sequel to The Knight and the Moth from multi-million-copy bestseller Rachel Gillig', authors: ['Rachel Gillig'], narrators: [], durationSec: 737 * 60 })
    const score = scoreCandidate(knave, candidate({ title: 'The Knave and the Moon', subtitle: null, author: 'Rachel Gillig', narrator: 'Samantha Hydeson, Rupert Channing', duration: 738, series: null, asin: 'B0FTMVDL29' }))
    expect(score.components.title).to.equal(1)
    expect(score.confidence).to.be.at.least(95)
  })

  it('isOtherBook: a title that disagrees together with the author or the length', () => {
    const dcc = item()
    expect(isOtherBook(scoreCandidate(dcc, candidate()))).to.equal(false)
    expect(isOtherBook(scoreCandidate(dcc, candidate({ title: 'A Totally Different Story', author: 'Somebody Else' })))).to.equal(true)
    expect(isOtherBook(scoreCandidate(dcc, candidate({ title: 'A Totally Different Story', duration: DCC_MIN * 2 })))).to.equal(true)
    // the same book under another title (author and length agree) is not plainly another book
    expect(isOtherBook(scoreCandidate(dcc, candidate({ title: 'A Totally Different Story' })))).to.equal(false)
    // the right title by another author is not "another book" either: it is scored and goes to review
    expect(isOtherBook(scoreCandidate(dcc, candidate({ author: 'Somebody Else' })))).to.equal(false)
  })
})
  describe('the same book with another runtime (Full Library cases, Audible US 2026-11)', () => {
    // item = the audio (minutes from the lab's measured length), candidates = Audible search results
    const pretty = item({ title: 'Pretty Girls', authors: ['Karin Slaughter'], narrators: ['Kathleen Early'], durationSec: 1200.3 * 60 })
    const prettyUs = candidate({ title: 'Pretty Girls', subtitle: null, author: 'Karin Slaughter', narrator: 'Kathleen Early', duration: 1086, series: null, asin: 'B0DT4ZPZYG', language: 'English' })
    const prettyDe = candidate({ title: 'Pretty Girls (German edition)', subtitle: null, author: 'Karin Slaughter', narrator: 'Nina Petri, Dietmar Wunder', duration: 478, series: null, asin: 'B0B42V62QR', language: 'German' })

    it('isSameBookOtherRuntime: title and author agree, only the runtime holds the score back', () => {
      const score = scoreCandidate(pretty, prettyUs)
      expect(score.confidence).to.equal(75)
      expect(score.language).to.equal('english')
      expect(isSameBookOtherRuntime(score)).to.equal(true)
      expect(isSameBookOtherRuntime(score, 'english')).to.equal(true)
      // Wedding People: 697 min of audio, Audible US 733 min, narrator Helen Laser on both
      const wedding = item({ title: 'The Wedding People - A Novel', authors: ['Alison Espach'], narrators: ['Helen Laser'], durationSec: 697.5 * 60 })
      const weddingUs = scoreCandidate(wedding, candidate({ title: 'The Wedding People', subtitle: null, author: 'Alison Espach', narrator: 'Helen Laser', duration: 733, series: null, asin: 'B0CKM5R899' }))
      expect(weddingUs.confidence).to.be.below(90)
      expect(isSameBookOtherRuntime(weddingUs)).to.equal(true)
    })

    it('isSameBookOtherRuntime: never for another book, another author, a fitting runtime or a translation', () => {
      // The Butcher Game (the sequel): title 0.61
      const butcher = item({ title: 'The Butcher and the Wren: A Novel', authors: ['Alaina Urquhart'], narrators: ['Sophie Amoss', 'Joe Knezevich'], durationSec: 417 * 60 })
      expect(isSameBookOtherRuntime(scoreCandidate(butcher, candidate({ title: 'The Butcher Game', subtitle: null, author: 'Alaina Urquhart', narrator: 'Sophie Amoss, Joe Knezevich', duration: 583, series: null, asin: 'B0FKTTD5DP' })))).to.equal(false)
      expect(isSameBookOtherRuntime(scoreCandidate(pretty, { ...prettyUs, author: 'Lisa Gardner' }))).to.equal(false)
      // the runtime fits: nothing to look for
      expect(isSameBookOtherRuntime(scoreCandidate(pretty, { ...prettyUs, duration: 1200 }))).to.equal(false)
      // no runtime at all is not "another runtime"
      expect(isSameBookOtherRuntime(scoreCandidate(pretty, { ...prettyUs, duration: 0 }))).to.equal(false)
      // the German edition: the title is the same, but it is a translation
      expect(isSameBookOtherRuntime(scoreCandidate(pretty, prettyDe), 'english')).to.equal(false)
      // a number in the title the candidate does not have is another book of a series
      expect(isSameBookOtherRuntime(scoreCandidate(item({ title: 'Dungeon Crawler Carl 02' }), candidate({ duration: DCC_MIN * 1.06 })))).to.equal(false)
      expect(isSameBookOtherRuntime(null)).to.equal(false)
    })

    it('a language tag on the item caps a translation (Vicious: the German edition no longer outranks the English ones)', () => {
      const vicious = item({ title: 'Vicious', authors: ['V. E. Schwab'], narrators: ['Noah Michael Levine'], durationSec: 596 * 60, language: 'english' })
      const german = scoreCandidate(vicious, candidate({ title: 'Vicious - Das Böse in uns', subtitle: null, author: 'V. E. Schwab', narrator: 'Jacob Weigert', duration: 623, series: null, asin: '3732454290', language: 'German' }))
      expect(german.caps).to.include('language')
      expect(german.confidence).to.be.at.most(60)
      const english = scoreCandidate(vicious, candidate({ title: 'Vicious', subtitle: null, author: 'V. E. Schwab', narrator: 'Jeremy Arthur', duration: 563, series: null, asin: 'B09N7PX86F', language: 'English' }))
      expect(english.caps).to.deep.equal([])
      expect(english.confidence).to.be.above(german.confidence)
      // no language tag, or one this code does not know: no cap
      expect(scoreCandidate({ ...vicious, language: null }, candidate({ title: 'Vicious', author: 'V. E. Schwab', duration: 623, asin: 'X', language: 'German' })).caps).to.not.include('language')
      expect(scoreCandidate({ ...vicious, language: 'english (us)' }, candidate({ title: 'Vicious', author: 'V. E. Schwab', duration: 623, asin: 'X', language: 'German' })).caps).to.not.include('language')
    })

    it('languageName, expectedLanguage and storesForLanguage', () => {
      expect(['eng', 'en', 'English', 'en-US', 'en_GB'].map(languageName)).to.deep.equal(['english', 'english', 'english', 'english', 'english'])
      expect(languageName('Deutsch')).to.equal('german')
      expect(languageName('')).to.equal(null)
      expect(expectedLanguage({ language: 'german' }, 'us')).to.equal('german')
      expect(expectedLanguage({ language: null }, 'us')).to.equal('english')
      expect(expectedLanguage({ language: 'klingon' }, 'de')).to.equal('german')
      expect(expectedLanguage({ language: null }, null)).to.equal(null)
      expect(storesForLanguage('English')).to.deep.equal(['us', 'uk', 'ca', 'au', 'in'])
      expect(storesForLanguage('german')).to.deep.equal(['de'])
      expect(storesForLanguage('dutch')).to.deep.equal([])
      expect(storesForLanguage(null)).to.deep.equal([])
    })

    it("otherEditionOf: the closest edition, with whether its narrator is the audio's", () => {
      expect(otherEditionOf(pretty, scoreCandidate(pretty, prettyUs))).to.deep.equal({ asin: 'B0DT4ZPZYG', title: 'Pretty Girls', narrator: 'Kathleen Early', runtimeMin: 1086, audioMin: 1200.3, diffPct: 9.5, sameNarrator: 'same' })
      // Station Eleven: the audio is read by Jack Hawkins, Audible US only has Kirsten Potter's
      const station = item({ title: 'Station Eleven', authors: ['Emily St John Mandel'], narrators: ['Jack Hawkins'], durationSec: 609 * 60 })
      const potter = scoreCandidate(station, candidate({ title: 'Station Eleven (Television Tie-In)', subtitle: null, author: 'Emily St. John Mandel', narrator: 'Kirsten Potter', duration: 640, series: null, asin: 'B00M27L7TC' }))
      expect(isSameBookOtherRuntime(potter)).to.equal(true)
      expect(otherEditionOf(station, potter).sameNarrator).to.equal('other')
      // Caliban's War: no narrator in the tags
      const caliban = item({ title: "Caliban's war", authors: ['James S.A. Corey'], narrators: [], durationSec: 1191 * 60 })
      const mays = scoreCandidate(caliban, candidate({ title: "Caliban's War", subtitle: null, author: 'James S. A. Corey', narrator: 'Jefferson Mays', duration: 1260, series: null, asin: 'B075DK95GS' }))
      expect(isSameBookOtherRuntime(mays)).to.equal(true)
      expect(otherEditionOf(caliban, mays).sameNarrator).to.equal('unknown')
    })

    it('a measured chapter runtime in place of a placeholder catalogue runtime (Invisible Women 720 -> 564.77 min)', () => {
      const women = item({ title: 'Invisible Women Data Bias in a World Designed for Men', authors: ['Caroline Criado Perez'], narrators: [], durationSec: 564.2 * 60 })
      const base = { title: 'Invisible Women', subtitle: 'Data Bias in a World Designed for Men', author: 'Caroline Criado Perez', narrator: 'Caroline Criado Perez', series: null, asin: 'B0HMZW737P' }
      const catalogue = scoreCandidate(women, candidate({ ...base, duration: 720 }))
      expect(catalogue.confidence).to.equal(70)
      expect(isSameBookOtherRuntime(catalogue)).to.equal(true)
      const measured = scoreCandidate(women, candidate({ ...base, duration: 564.77, catalogDuration: 720 }))
      expect(measured.confidence).to.be.at.least(95)
      expect(measured).to.include({ durationMin: 564.77, catalogDurationMin: 720 })
      expect(isSameBookOtherRuntime(measured)).to.equal(false)
    })
  })

