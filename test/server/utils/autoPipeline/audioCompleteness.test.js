const { expect } = require('chai')

const { releaseParts, incompleteAudio, incompleteText, missingPartsText } = require('../../../../server/utils/autoPipeline/audioCompleteness')
const { scoreCandidate } = require('../../../../server/utils/autoPipeline/matchScore')

/** audio files as the lab's Full Library has them: file name, album and disc tags */
function files(names, { album = null, disc = null, exclude = [] } = {}) {
  return names.map((filename, i) => ({ index: i + 1, exclude: exclude.includes(i), metadata: { filename }, metaTags: { ...(album !== null ? { tagAlbum: typeof album === 'function' ? album(i) : album } : {}), ...(disc !== null ? { tagDisc: typeof disc === 'function' ? disc(i) : disc } : {}) } }))
}
const range = (n, f) => Array.from({ length: n }, (_, i) => f(i + 1))
const pad = (n, w = 3) => String(n).padStart(w, '0')

// Full Library: Nemesis Games holds only "Part 2" of the release, 27 files, 471.3 min; Audible's edition 1086 min
const NEMESIS_FILES = files(
  range(27, (n) => `Nemesis Games (Unabridged) Part 2 - ${pad(n)}.mp3`),
  { album: 'Nemesis Games (Unabridged) Part 2' }
)
const NEMESIS_ITEM = { title: 'Nemesis Games', subtitle: '', authors: ['James S.A. Corey'], narrators: [], durationSec: 28277.733878, series: [], language: 'english' }
const NEMESIS_US = { asin: 'B00Y1O1FYG', title: 'Nemesis Games', author: 'James S. A. Corey', narrator: 'Jefferson Mays', duration: 1086, language: 'English' }

describe('audioCompleteness', () => {
  describe('releaseParts', () => {
    it('every file names the same part, part 1 is not there (Nemesis Games: "Part 2 - 001" to "- 027")', () => {
      expect(releaseParts(NEMESIS_FILES, 'Nemesis Games')).to.deep.equal({ kind: 'part', source: 'filename', present: [2], missing: [1], total: null })
    })

    it('the album tag when the file names do not say ("02 - Track.mp3", album "Book, Disc 2 of 3")', () => {
      const parts = releaseParts(files(range(9, (n) => `${pad(n, 2)} - Track.mp3`), { album: 'Some Book, Disc 2 of 3' }), 'Some Book')
      expect(parts).to.deep.equal({ kind: 'disc', source: 'album', present: [2], missing: [1, 3], total: 3 })
    })

    it('the disc tag ("2/3") when neither the file names nor the album say', () => {
      const parts = releaseParts(files(range(4, (n) => `${pad(n, 2)}.mp3`), { album: 'Some Book', disc: (i) => (i < 2 ? '2/3' : '3/3') }), 'Some Book')
      expect(parts).to.deep.equal({ kind: 'disc', source: 'disc-tag', present: [2, 3], missing: [1], total: 3 })
    })

    it('a gap between the parts present ("Part 1", "Part 3")', () => {
      expect(releaseParts(files(['Book Part 1 - 01.mp3', 'Book Part 1 - 02.mp3', 'Book Part 3 - 01.mp3']), 'Book').missing).to.deep.equal([2])
    })

    it('every part present: nothing missing (Black Ice-Part01 to -Part10, Iona Iverson-Part01 to -Part07, a fixture part0 to part3)', () => {
      const blackIce = releaseParts(files(range(10, (n) => `Black Ice-Part${pad(n, 2)}.mp3`), { album: 'Black Ice' }), 'Black Ice')
      expect(blackIce).to.deep.equal({ kind: 'part', source: 'filename', present: range(10, (n) => n), missing: [], total: null })
      expect(releaseParts(files(range(7, (n) => `Iona Iverson's Rules for Commuting-Part${pad(n, 2)}.mp3`)), "Iona Iverson's Rules for Commuting - A Novel").missing).to.deep.equal([])
      expect(releaseParts(files(['part0.mp3', 'part1.mp3', 'part2.mp3', 'part3.mp3']), 'Dungeon Crawler Carl').missing).to.deep.equal([])
      // "Part 1" of a release that has one part
      expect(releaseParts(files(['Book Part 1 - 01.mp3', 'Book Part 1 - 02.mp3']), 'Book').missing).to.deep.equal([])
    })

    it('disc tags that say nothing: 1/1 (Listen for the Lie, A Parade of Horribles), 0/0 (The Night Circus), 0 (Restless Stars)', () => {
      expect(releaseParts(files(range(87, (n) => `${pad(n, 2)} - Listen for the Lie - Amy Tintera.mp3`), { album: 'Listen for the Lie', disc: '1/1' }), 'Listen for the Lie').missing).to.deep.equal([])
      expect(releaseParts(files(['A Parade of Horribles.m4b'], { album: 'A Parade of Horribles: Dungeon Crawler Carl, Book 8', disc: '1/1' }), 'A Parade of Horribles').missing).to.deep.equal([])
      expect(releaseParts(files(range(25, (n) => `The Night Circus ${n}.mp3`), { album: 'The Night Circus', disc: '0/0' }), 'The Night Circus')).to.equal(null)
      expect(releaseParts(files(['Restless Stars - Zodiac Acadedemy - Book 9.m4a'], { disc: '0' }), 'Restless Stars')).to.equal(null)
    })

    it('files that do not all name a part: none (chapter files with a "Part One" file among them, plain track numbers)', () => {
      expect(releaseParts(files(['01 - Part 1.mp3', '02 - Chapter 1.mp3', '03 - Chapter 2.mp3', '04 - Part 3.mp3']), 'Book')).to.equal(null)
      expect(releaseParts(files(range(30, (n) => `${pad(n, 2)} - Book.mp3`)), 'Book')).to.equal(null)
      expect(releaseParts([], 'Book')).to.equal(null)
    })

    it('labels of two kinds are none ("Part 2 - 01", "CD 1 - 02")', () => {
      expect(releaseParts(files(['Book Part 2 - 01.mp3', 'Book CD 1 - 02.mp3']), 'Book')).to.equal(null)
    })

    it("a part number that is the book's own name is not a part of a release (Dune: Part 2, every file \"Dune Part 2 - 01\")", () => {
      expect(releaseParts(files(range(5, (n) => `Dune Part 2 - ${pad(n, 2)}.mp3`)), 'Dune: Part 2')).to.equal(null)
    })

    it('words that only contain a label are not one (Party, Apartment, Scripts, Abcd 2)', () => {
      expect(releaseParts(files(['Party 2 - 01.mp3', 'Party 2 - 02.mp3']), 'Party')).to.equal(null)
      expect(releaseParts(files(['Apartment 2 - 01.mp3', 'Apartment 2 - 02.mp3']), 'Apartment')).to.equal(null)
      expect(releaseParts(files(['Scripts 2 - 01.mp3', 'Scripts 2 - 02.mp3']), 'Scripts')).to.equal(null)
      expect(releaseParts(files(['Abcd 2 - 01.mp3', 'Abcd 2 - 02.mp3']), 'Abcd')).to.equal(null)
    })

    it('excluded files are left out; a number above the part limit is a file number, not a part', () => {
      expect(releaseParts(files(['Book Part 1 - 01.mp3', 'Book Part 2 - 01.mp3', 'bonus.mp3'], { exclude: [2] }), 'Book').missing).to.deep.equal([])
      expect(releaseParts(files(['Book Part 45.mp3', 'Book Part 46.mp3']), 'Book')).to.equal(null)
    })
  })

  describe('incompleteAudio', () => {
    it('Nemesis Games: part 1 missing and the English edition 1086 min against 471 min of audio', () => {
      const edition = scoreCandidate(NEMESIS_ITEM, NEMESIS_US)
      const incomplete = incompleteAudio(NEMESIS_ITEM, edition, releaseParts(NEMESIS_FILES, 'Nemesis Games'))
      expect(incomplete).to.deep.equal({
        asin: 'B00Y1O1FYG',
        title: 'Nemesis Games',
        narrator: 'Jefferson Mays',
        runtimeMin: 1086,
        audioMin: 471.3,
        missingMin: 614.7,
        parts: { kind: 'part', present: [2], missing: [1], total: null, source: 'filename' }
      })
      expect(incompleteText(incomplete)).to.equal('audio incomplete (471 of 1086 min, part 1 missing)')
    })

    it('a part missing but the edition within the edition cap (another reading, other front matter): not incomplete', () => {
      const parts = releaseParts(NEMESIS_FILES, 'Nemesis Games')
      expect(incompleteAudio(NEMESIS_ITEM, scoreCandidate(NEMESIS_ITEM, { ...NEMESIS_US, duration: 471.3 * 1.14 }), parts)).to.equal(null)
      // the audio longer than the edition (an abridgement on Audible)
      expect(incompleteAudio(NEMESIS_ITEM, scoreCandidate(NEMESIS_ITEM, { ...NEMESIS_US, duration: 300 }), parts)).to.equal(null)
    })

    it('far shorter than the edition but no part missing (an abridged recording, a release in one part): not incomplete', () => {
      const edition = scoreCandidate(NEMESIS_ITEM, NEMESIS_US)
      expect(incompleteAudio(NEMESIS_ITEM, edition, releaseParts(files(range(27, (n) => `Nemesis Games - ${pad(n)}.mp3`)), 'Nemesis Games'))).to.equal(null)
      expect(incompleteAudio(NEMESIS_ITEM, edition, releaseParts(files(['Nemesis Games Part 1.mp3', 'Nemesis Games Part 2.mp3']), 'Nemesis Games'))).to.equal(null)
      expect(incompleteAudio(NEMESIS_ITEM, null, releaseParts(NEMESIS_FILES, 'Nemesis Games'))).to.equal(null)
    })

    it('missingPartsText lists the parts', () => {
      expect(missingPartsText({ kind: 'disc', missing: [1, 3, 4] })).to.equal('discs 1, 3 and 4')
      expect(missingPartsText({ kind: 'part', missing: [1] })).to.equal('part 1')
    })
  })
})
