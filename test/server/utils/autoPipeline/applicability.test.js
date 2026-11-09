const { expect } = require('chai')
const { pipelineApplicability, isNotApplicable, NOT_APPLICABLE } = require('../../../../server/utils/autoPipeline/applicability')

const file = (filename) => ({ ino: filename, metadata: { filename, ext: filename.slice(filename.lastIndexOf('.')), path: `/books/x/${filename}` } })
const audio = (filename, exclude = false) => ({ ...file(filename), exclude })

function item({ audioFiles = [], files = [], ebook = null, mediaType = 'book', isMissing = false } = {}) {
  return {
    mediaType,
    isBook: mediaType === 'book',
    isMissing,
    libraryFiles: files.map(file),
    media: { audioFiles, ebookFile: ebook ? file(ebook) : null }
  }
}

describe('autoPipeline/applicability', () => {
  describe('not applicable (nothing is wrong)', () => {
    it('Another Country: an .epub, cover.jpg and metadata.json, no audio -> ebook-only', () => {
      const result = pipelineApplicability(item({ files: ['Another Country by James Baldwin.epub', 'cover.jpg', 'metadata.json'], ebook: 'Another Country by James Baldwin.epub' }))
      expect(result).to.deep.equal({ code: 'ebook-only', applicable: false, problem: false, reason: 'ebook only, no audio: matching and chapters do not apply' })
      expect(isNotApplicable(result.code)).to.equal(true)
    })

    it('Quidditch Through the Ages: .epub with an .opf -> ebook-only', () => {
      const result = pipelineApplicability(item({ files: ['Quidditch Through the Ages - J. K. Rowling.epub', 'cover.jpg', 'metadata.json', 'metadata.opf'], ebook: 'Quidditch Through the Ages - J. K. Rowling.epub' }))
      expect(result.code).to.equal('ebook-only')
    })

    it('a supplementary ebook only (no primary ebook set) is still ebook-only', () => {
      expect(pipelineApplicability(item({ files: ['book.pdf', 'cover.jpg'] })).code).to.equal('ebook-only')
    })

    it('an upper-case extension counts', () => {
      expect(pipelineApplicability(item({ files: ['BOOK.EPUB'] })).code).to.equal('ebook-only')
    })

    it('a podcast is not a book', () => {
      const result = pipelineApplicability(item({ mediaType: 'podcast', files: ['ep1.mp3'] }))
      expect(result).to.include({ code: 'not-book', applicable: false, problem: false })
    })

    it('only ebook-only and not-book are not applicable', () => {
      expect([...NOT_APPLICABLE].sort()).to.deep.equal(['ebook-only', 'not-book'])
      for (const code of ['missing', 'audio-unreadable', 'audio-excluded', 'no-media', null, undefined, 'skipped']) expect(isNotApplicable(code)).to.equal(false)
    })
  })

  describe('processed (negative cases)', () => {
    it('an audiobook with audio is processed', () => {
      expect(pipelineApplicability(item({ audioFiles: [audio('part0.mp3'), audio('part1.mp3')], files: ['part0.mp3', 'part1.mp3', 'cover.jpg'] }))).to.equal(null)
    })

    it('an audiobook that also has an ebook is processed', () => {
      expect(pipelineApplicability(item({ audioFiles: [audio('book.m4b')], files: ['book.m4b', 'book.epub'], ebook: 'book.epub' }))).to.equal(null)
    })

    it('one included audio file is enough', () => {
      expect(pipelineApplicability(item({ audioFiles: [audio('a.mp3', true), audio('b.mp3')], files: ['a.mp3', 'b.mp3'] }))).to.equal(null)
    })

    it('an item without libraryFiles (old rows) but with audio is processed', () => {
      expect(pipelineApplicability({ mediaType: 'book', isBook: true, media: { audioFiles: [audio('a.mp3')] } })).to.equal(null)
    })
  })

  describe('real problems keep a precise reason', () => {
    it('missing files', () => {
      expect(pipelineApplicability(item({ isMissing: true, ebook: 'b.epub', files: ['b.epub'] }))).to.include({ code: 'missing', problem: true, reason: "the item's files are missing on disk" })
    })

    it('audio files in the folder that the scanner could not read, even next to an ebook', () => {
      expect(pipelineApplicability(item({ files: ['01.mp3', '02.mp3', 'book.epub'], ebook: 'book.epub' }))).to.deep.equal({
        code: 'audio-unreadable',
        applicable: true,
        problem: true,
        reason: 'no playable audio: 2 audio files in the folder could not be read (corrupt or unsupported)'
      })
      expect(pipelineApplicability(item({ files: ['book.m4b'] })).reason).to.equal('no playable audio: 1 audio file in the folder could not be read (corrupt or unsupported)')
    })

    it('no audio and no ebook', () => {
      expect(pipelineApplicability(item({ files: ['cover.jpg', 'notes.txt'] }))).to.include({ code: 'no-media', problem: true })
    })

    it('every audio file excluded: skipped with the reason, not a failure and not "not applicable"', () => {
      const result = pipelineApplicability(item({ audioFiles: [audio('a.mp3', true)], files: ['a.mp3', 'b.epub'], ebook: 'b.epub' }))
      expect(result).to.deep.equal({ code: 'audio-excluded', applicable: true, problem: false, reason: 'every audio file is excluded from playback (1 file)' })
    })

    it('no item', () => {
      expect(pipelineApplicability(null)).to.include({ code: 'missing', problem: true })
    })
  })
})
