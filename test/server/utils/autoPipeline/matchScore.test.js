const { expect } = require('chai')

const { scoreCandidate, pickMatch, titleVariants, itemForScoring, regionForLocale, fileRegionOf, isBlurbSubtitle, searchTitleFor, isOtherBook, isSameBookOtherRuntime, storesForLanguage, otherEditionOf, languageName, expectedLanguage, isTranslationOf } = require('../../../../server/utils/autoPipeline/matchScore')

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
    expect(itemForScoring(li)).to.deep.equal({ title: 'Black Ice', subtitle: '', authors: ['A. Writer'], narrators: ['Jo Reader'], durationSec: 3600, series: [{ name: 'Ice', sequence: '3' }], language: 'english', altTitles: [], altAuthors: [] })
    // with a folder and tags: the other local records of the title and authors
    const placed = itemForScoring({ ...li, relPath: 'A. Writer/Ice/Book 3 - Black Ice', media: { ...li.media, includedAudioFiles: [{ metaTags: { tagAlbum: 'Black Ice (Ice #3)', tagAlbumArtist: 'A. Writer', tagArtist: 'Jo Reader' } }] } })
    expect(placed.altTitles).to.deep.equal(['Black Ice', 'Black Ice (Ice #3)'])
    expect(placed.altAuthors).to.deep.equal([['A. Writer'], ['Jo Reader']])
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

// Real library items whose tags are noisy (lab Full Library, 2026-11-08): the match must see through the noise, and
// must not let the noise make another book look like this one.
describe('autoPipeline matchScore noisy local metadata', () => {
  const { localMetadataSources, searchQueriesFor, tidySearchTitle } = require('../../../../server/utils/autoPipeline/matchScore')

  function libraryItem({ title, authors = [], narrators = [], series = [], duration, relPath = 'x', isFile = false, tags = {} }) {
    return { relPath, isFile, media: { title, subtitle: null, authors: authors.map((name) => ({ name })), narrators, duration, series: series.map(([name, sequence]) => ({ name, bookSeries: { sequence } })), includedAudioFiles: [{ metaTags: tags }] } }
  }
  const hp7 = () =>
    itemForScoring(
      libraryItem({
        title: 'HP07: Harry Potter And The Deathly Hallows',
        authors: ['Stephen Fry'],
        narrators: ['J.K. Rowling'],
        series: [['J K Rowling - Harry Potter 1-7 Unabridged Audiobooks Narrated by Stephen Fry', null]],
        duration: 86494,
        relPath: 'J. K. Rowling/Harry Potter Series/J K Rowling - Harry Potter 1-7 Unabridged Audiobooks Narrated by Stephen Fry/7 HARRY POTTER AND THE DEATHLY HALLOWS',
        tags: { tagArtist: 'Stephen Fry', tagComposer: 'J.K. Rowling', tagAlbum: 'HP07: Harry Potter And The Deathly Hallows' }
      })
    )
  const fry7 = (o = {}) => ({ title: 'Harry Potter and the Deathly Hallows (Narrated by Stephen Fry)', subtitle: null, author: 'J.K. Rowling', narrator: 'Stephen Fry', duration: 1439, series: [{ series: 'Harry Potter (Narrated by Stephen Fry)', sequence: '7' }], asin: 'B0D1CWTPYD', ...o })
  const ynkCandidate = { title: "You'll Never Know", author: 'Caleb Stephens', narrator: 'Danny Montooth, Brittany Pressley, Adam Verner', duration: 584, asin: 'B0FL851H9J' }

  it('localMetadataSources reads the folder layout as the scanner does, plus the album and artist tags', () => {
    const src = localMetadataSources(libraryItem({ title: 'The Glass Castle', authors: ['The Glass Castle'], relPath: 'Jeannette Walls/The Glass Castle', tags: { tagAlbumArtist: 'Jeannette Walls', tagAlbum: 'The Glass Castle' } }))
    expect(src.altTitles).to.deep.equal(['The Glass Castle'])
    expect(src.altAuthors).to.deep.equal([['Jeannette Walls']])
    // a deep layout: the top folder too
    expect(hp7().altAuthors).to.deep.include(['J. K. Rowling'])
    // a single folder is the title, not an author; a single file has no folder
    expect(localMetadataSources(libraryItem({ title: 'Big Swiss', relPath: 'Jen Beagin' }))).to.deep.equal({ altTitles: ['Jen Beagin'], altAuthors: [] })
    expect(localMetadataSources(libraryItem({ title: 'Book', relPath: 'Book.m4b', isFile: true })).altTitles).to.deep.equal([])
  })

  it('titleVariants: bracketed tags, roman numbered series, series codes, leading book numbers, a repeated article', () => {
    expect(titleVariants('Golden Son [Red Rising II]', ['Red Rising'])).to.include('Golden Son')
    expect(titleVariants('I Will Break You [Pen Pals Duet, bk 1] (Unabridged)', [])).to.include('I Will Break You (Unabridged)')
    expect(titleVariants('ZA - Ruthless Fae', ['Zodiac Academy'])).to.include('Ruthless Fae')
    expect(titleVariants('HP07: Harry Potter And The Deathly Hallows', ['Harry Potter (Narrated by Stephen Fry)'])).to.include('Harry Potter And The Deathly Hallows')
    expect(titleVariants('14 A Memory of Light', ['The Wheel of Time'])).to.include('A Memory of Light')
    expect(titleVariants('The The 4 Disciplines of Execution', [])).to.include('The 4 Disciplines of Execution')
    // a code that is not the initials of a series stays
    expect(titleVariants('ZA - Ruthless Fae', ['Ruthless Boys of the Zodiac'])).to.not.include('Ruthless Fae')
    // a doubled word that is not an article stays
    expect(titleVariants('Bora Bora', [])).to.deep.equal(['Bora Bora'])
  })

  it('narrator as author, title as author and series as author: the real author is found in the other local records', () => {
    // HP: author and narrator fields swapped, the author only in the top folder
    const s = scoreCandidate(hp7(), fry7())
    expect(s.components).to.include({ title: 1, author: 1, narrator: 1 })
    expect(s.confidence).to.be.at.least(95)
    // The Glass Castle by "The Glass Castle"; the folder names Jeannette Walls
    const glass = itemForScoring(libraryItem({ title: 'The Glass Castle', authors: ['The Glass Castle'], duration: 625 * 60, relPath: 'Jeannette Walls/The Glass Castle' }))
    expect(scoreCandidate(glass, { title: 'The Glass Castle', subtitle: 'A Memoir', author: 'Jeannette Walls', narrator: 'Jeannette Walls', duration: 625, asin: 'B0043WI3N2' }).components.author).to.equal(1)
    // 14 A Memory of Light by "The Wheel of Time" (the series)
    const amol = itemForScoring(libraryItem({ title: '14 A Memory of Light', authors: ['The Wheel of Time'], narrators: ['Kate Reading', 'Michael Kramer'], series: [['The Wheel of Time', null]], duration: 150471, relPath: 'Robert Jordan/The Wheel Of Time' }))
    const ms = scoreCandidate(amol, { title: 'A Memory of Light', subtitle: 'Book Fourteen of The Wheel of Time', author: 'Robert Jordan, Brandon Sanderson', narrator: 'Michael Kramer, Kate Reading', duration: 2507, series: [{ series: 'The Wheel of Time', sequence: '14' }], asin: 'B009OJXEOW' })
    expect(ms.components).to.include({ title: 1, author: 1, narrator: 1 })
    expect(ms.caps).to.deep.equal([])
  })

  it('narrators and stray initials in the author field are not counted as authors', () => {
    // "Jen Beagin, Rebecca Lowman, C" (narrator + a cut-off name)
    const swiss = itemForScoring(libraryItem({ title: 'Big Swiss', authors: ['Jen Beagin', 'Rebecca Lowman', 'C'], duration: 40565, relPath: 'Jen Beagin' }))
    const s = scoreCandidate(swiss, { title: 'Big Swiss', subtitle: 'A Novel', author: 'Jen Beagin', narrator: 'Rebecca Lowman, Carlotta Brentan, Stephen Graybill, Joy Osmanski, Matt Pittenger', duration: 676, asin: 'B09WT4RNTV' })
    expect(s.components).to.include({ author: 1, narrator: 1 })
    expect(s.confidence).to.be.at.least(95)
    // "Nick Medina/Elva Guerra", "Kate Morton - Claire Foy": two people in one name
    const sisters = itemForScoring(libraryItem({ title: 'Sisters of the Lost Nation', authors: ['Nick Medina/Elva Guerra'], narrators: ['Elva Guerra'], duration: 34390 }))
    expect(scoreCandidate(sisters, { title: 'Sisters of the Lost Nation', author: 'Nick Medina', narrator: 'Elva Guerra, Nick Medina', duration: 573, asin: 'B0B8TF3155' }).components.author).to.equal(1)
    const home = itemForScoring(libraryItem({ title: 'Homecoming', authors: ['Kate Morton - Claire Foy'], narrators: ['Claire Foy'], duration: 63521 }))
    expect(scoreCandidate(home, { title: 'Homecoming', author: 'Kate Morton', narrator: 'Claire Foy', duration: 1058, asin: 'B0BWS9HPJQ' }).confidence).to.equal(100)
    // a role after a name is not another person
    const gilmore = itemForScoring(libraryItem({ title: 'The Third Gilmore Girl', authors: ['Kelly Bishop', 'Amy Sherman-Palladino - foreword'], narrators: ['Kelly Bishop'], duration: 300 * 60 }))
    expect(scoreCandidate(gilmore, { title: 'The Third Gilmore Girl', author: 'Kelly Bishop, Amy Sherman-Palladino - introduction', narrator: 'Kelly Bishop', duration: 300, asin: 'B0CWJ2G1FS' }).components.author).to.equal(1)
  })

  it('a candidate titled with only its series and number is compared by its subtitle', () => {
    const fae = itemForScoring(libraryItem({ title: 'ZA - Ruthless Fae', authors: ['Caroline Peckham', 'Susanne Valenti'], duration: 57039 }))
    const s = scoreCandidate(fae, { title: 'Zodiac Academy 2', subtitle: 'Ruthless Fae: An Academy Bully Romance', author: 'Caroline Peckham, Susanne Valenti', narrator: 'Bridget Bordeaux, Jake Bordeaux', duration: 950, series: [{ series: 'Zodiac Academy', sequence: '2' }], asin: 'B097S6SD3C' })
    expect(s.components.title).to.equal(1)
    expect(s.confidence).to.be.at.least(95)
  })

  it('the folder title counts when the metadata title only names the series and number', () => {
    const rr5 = itemForScoring(libraryItem({ title: 'Red Rising, Book 5', authors: ['Pierce Brown'], duration: 122321, relPath: 'Pirece Brown/Dark Age' }))
    const s = scoreCandidate(rr5, { title: 'Dark Age', author: 'Pierce Brown', narrator: 'Tim Gerard Reynolds', duration: 2038, series: [{ series: 'Red Rising', sequence: '5' }], asin: '1980000174' })
    expect(s.components.title).to.equal(1)
    expect(s.confidence).to.be.at.least(95)
  })

  describe('negative: the noise handling does not make another book match', () => {
    it('the author field naming only a narrator, with no other author record, is no author evidence (capped at 80)', () => {
      const ynk = itemForScoring(libraryItem({ title: "You'll Never Know", authors: ['Adam Verner'], duration: 34649 }))
      const s = scoreCandidate(ynk, ynkCandidate)
      expect(s.components.author).to.equal(null)
      expect(s.caps).to.include('evidence')
      expect(s.confidence).to.be.at.most(80)
      // the album artist tag names him: then it is a match
      const tagged = itemForScoring(libraryItem({ title: "You'll Never Know", authors: ['Adam Verner'], duration: 34649, relPath: "Caleb Stephens/You'll Never Know", tags: { tagAlbumArtist: 'Caleb Stephens', tagArtist: 'Adam Verner' } }))
      expect(scoreCandidate(tagged, ynkCandidate).confidence).to.be.at.least(95)
    })

    it('a folder author does not override a real author in the metadata', () => {
      const it1 = itemForScoring(libraryItem({ title: 'Morning Star', authors: ['Somebody Else'], duration: 1310 * 60, relPath: 'Pierce Brown/Morning Star' }))
      const s = scoreCandidate(it1, { title: 'Morning Star', author: 'Pierce Brown', narrator: 'Tim Gerard Reynolds', duration: 1310, asin: 'B019NMZ6FE' })
      expect(s.caps).to.include('author')
      expect(s.confidence).to.be.at.most(60)
    })

    it('another book of the series stays capped: a leading number or series code the candidate does not have', () => {
      // "14 A Memory of Light" against book 13 of the series
      const amol = itemForScoring(libraryItem({ title: '14 A Memory of Light', authors: ['Robert Jordan'], series: [['The Wheel of Time', null]], duration: 2507 * 60 }))
      const s = scoreCandidate(amol, { title: 'Towers of Midnight', author: 'Robert Jordan, Brandon Sanderson', duration: 2500, series: [{ series: 'The Wheel of Time', sequence: '13' }], asin: 'B0041KLC6M' })
      expect(s.confidence).to.be.at.most(60)
      // "HP07: ..." against book 6, whose title is close
      const s6 = scoreCandidate(hp7(), fry7({ title: 'Harry Potter and the Half-Blood Prince (Narrated by Stephen Fry)', series: [{ series: 'Harry Potter (Narrated by Stephen Fry)', sequence: '6' }], asin: 'B0D1CWLB8H' }))
      expect(s6.confidence).to.be.at.most(70)
    })

    it('an author field that is the title is not an author, but a real author named like a series is', () => {
      const glass = itemForScoring(libraryItem({ title: 'The Glass Castle', authors: ['The Glass Castle'], duration: 625 * 60 }))
      const s = scoreCandidate(glass, { title: 'The Glass Castle', author: 'Jeannette Walls', narrator: 'Jeannette Walls', duration: 625, asin: 'B0043WI3N2' })
      expect(s.components.author).to.equal(null)
      expect(s.confidence).to.be.at.most(80)
      const brom = itemForScoring(libraryItem({ title: 'Slewfoot', authors: ['Brom'], narrators: ['Barrie Kreinik'], series: [['Brom', null]], duration: 700 * 60 }))
      expect(scoreCandidate(brom, { title: 'Slewfoot', author: 'Brom', narrator: 'Barrie Kreinik', duration: 700, asin: '1250829925' }).confidence).to.equal(100)
    })

    it('a narrator named in the author field does not make a book by someone else match', () => {
      // the same title and narrator, another author
      const it1 = itemForScoring(libraryItem({ title: 'Homecoming', authors: ['Kate Morton - Claire Foy'], narrators: ['Claire Foy'], duration: 63521 }))
      const s = scoreCandidate(it1, { title: 'Homecoming', author: 'Somebody Else', narrator: 'Claire Foy', duration: 1058, asin: 'B0OTHER001' })
      expect(s.caps).to.include('author')
    })
  })

  it('tidySearchTitle and searchQueriesFor: tidied titles, other local titles and authors, narrators last', () => {
    expect(tidySearchTitle('HP07: Harry Potter And The Deathly Hallows')).to.equal('Harry Potter And The Deathly Hallows')
    expect(tidySearchTitle('ZA - Ruthless Fae')).to.equal('Ruthless Fae')
    expect(tidySearchTitle('The The 4 Disciplines of Execution')).to.equal('The 4 Disciplines of Execution')
    expect(tidySearchTitle('14 A Memory of Light')).to.equal('A Memory of Light')
    expect(tidySearchTitle('Golden Son [Red Rising II]')).to.equal('Golden Son')
    const q = searchQueriesFor(hp7())
    expect(q.titles[0]).to.equal('Harry Potter And The Deathly Hallows')
    expect(q.authors).to.include.members(['Stephen Fry', 'J. K. Rowling', 'J.K. Rowling'])
    expect(q.searches).to.deep.include({ title: 'Harry Potter And The Deathly Hallows', author: 'J. K. Rowling' })
    expect(q.searches.length).to.be.at.most(8)
    // the first search (searchTitleFor + the author field) is not repeated
    expect(q.searches).to.not.deep.include({ title: searchTitleFor(hp7()), author: 'Stephen Fry' })
    // an author field that is the title is not searched as an author
    const glass = itemForScoring(libraryItem({ title: 'The Glass Castle', authors: ['The Glass Castle'], relPath: 'Jeannette Walls/The Glass Castle' }))
    expect(searchQueriesFor(glass).searches).to.deep.equal([{ title: 'The Glass Castle', author: 'Jeannette Walls' }])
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

    describe('a close translation is no rival (Demon Copperhead, Audible US 2026-11)', () => {
      // the audio: 1263.2 min, no language tag, no narrator; Audible US lists the German, French and Italian editions
      const demon = item({ title: 'Demon Copperhead', authors: ['Barbara Kingsolver'], narrators: [], durationSec: 75792.834218, language: null })
      const us = candidate({ title: 'Demon Copperhead', subtitle: null, author: 'Barbara Kingsolver', narrator: 'Charlie Thurston', duration: 1263, series: null, asin: 'B09QH6P7X4', language: 'English' })
      const de = candidate({ title: 'Demon Copperhead (German edition)', subtitle: null, author: 'Barbara Kingsolver', narrator: 'Fabian Busch', duration: 1239, series: null, asin: 'B0CQSZ2LRR', language: 'German' })
      const fr = candidate({ title: "On m'appelle Demon Copperhead", subtitle: null, author: 'Barbara Kingsolver', narrator: 'Benjamin Jungers', duration: 1324, series: null, asin: 'B0CVQGK3ZP', language: 'French' })
      const it_ = candidate({ title: 'Demon Copperhead', subtitle: null, author: 'Barbara Kingsolver', narrator: 'Riccardo Ricobello', duration: 1391, series: null, asin: 'B0CP2RB5YQ', language: 'Italian' })
      const results = [us, de, fr, it_]

      it('was ambiguous without the store language: the German edition scores 97', () => {
        const decision = pickMatch(demon, results, 95)
        expect(decision).to.include({ result: 'needs-review', reason: 'ambiguous', asin: 'B09QH6P7X4', confidence: 100 })
        expect(decision.candidates[1]).to.include({ asin: 'B0CQSZ2LRR', confidence: 97, language: 'german' })
      })

      it('the US store sells English: the German edition is a translation, the English one is matched', () => {
        const decision = pickMatch({ ...demon, storeLanguage: 'english' }, results, 95)
        expect(decision).to.include({ result: 'matched', reason: null, asin: 'B09QH6P7X4', confidence: 100 })
        expect(decision.candidate.asin).to.equal('B09QH6P7X4')
        // the translation is still listed for the review UI, it is only no rival
        expect(decision.candidates.map((c) => c.asin)).to.include('B0CQSZ2LRR')
        // the language tag decides when there is one (and caps the translation, as for Vicious)
        expect(pickMatch({ ...demon, language: 'english', storeLanguage: 'german' }, results, 95)).to.include({ result: 'matched', asin: 'B09QH6P7X4' })
      })

      it('negative: a translation that fits better is never set aside, the store language edition stays its rival', () => {
        // the audio is the German reading (its runtime): the English edition 1.9 % off is within 3 points
        const decision = pickMatch({ ...demon, durationSec: 1239 * 60, storeLanguage: 'english' }, results, 95)
        expect(decision).to.include({ result: 'needs-review', reason: 'ambiguous', asin: 'B0CQSZ2LRR' })
        // in the German store the same audio is the German edition
        expect(pickMatch({ ...demon, durationSec: 1239 * 60, storeLanguage: 'german' }, results, 95)).to.include({ result: 'matched', asin: 'B0CQSZ2LRR' })
      })

      it('negative: two editions in the same language, an unknown language or no store language stay ambiguous', () => {
        const usOther = { ...us, asin: 'B0OTHERUS1', narrator: 'Someone Else' }
        expect(pickMatch({ ...demon, storeLanguage: 'english' }, [us, usOther], 95)).to.include({ result: 'needs-review', reason: 'ambiguous' })
        for (const language of [null, 'Klingon', 'Dutch']) {
          expect(pickMatch({ ...demon, storeLanguage: 'english' }, [us, { ...de, language }], 95), String(language)).to.include({ result: 'needs-review', reason: 'ambiguous' })
        }
        // a best candidate without a language is not known to be the store's
        expect(pickMatch({ ...demon, storeLanguage: 'english' }, [{ ...us, language: null }, de], 95)).to.include({ result: 'needs-review', reason: 'ambiguous' })
        expect(pickMatch({ ...demon, storeLanguage: null }, results, 95)).to.include({ result: 'needs-review', reason: 'ambiguous' })
        expect(pickMatch({ ...demon, storeLanguage: 'klingon' }, results, 95)).to.include({ result: 'needs-review', reason: 'ambiguous' })
      })

      it('negative: a translation read by the item narrator stays a rival', () => {
        const best = scoreCandidate(demon, us)
        const german = scoreCandidate(demon, de)
        expect(isTranslationOf(best, german, 'english')).to.equal(true)
        expect(isTranslationOf(best, { ...german, components: { ...german.components, narrator: 1 } }, 'english')).to.equal(false)
        expect(isTranslationOf({ ...best, components: { ...best.components, narrator: 0.4 } }, { ...german, components: { ...german.components, narrator: 0.3 } }, 'english')).to.equal(true)
        expect(isTranslationOf(best, german, null)).to.equal(false)
        expect(isTranslationOf(best, scoreCandidate(demon, { ...us, asin: 'B0OTHERUS1' }), 'english')).to.equal(false)
      })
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

