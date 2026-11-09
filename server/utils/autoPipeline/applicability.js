const Path = require('path')
const globals = require('../globals')

/**
 * Whether the auto pipeline (repair, match, chapters, EPUB) has anything to do for a library item, and when it has
 * not, the precise reason. The pipeline needs a book with audio it can read. Items without audio are of two kinds:
 *
 * - not applicable (`applicable: false`, the pipeline skips them and nothing is wrong): an ebook-only book, or an item
 *   that is not a book. Matching and chapters are about audio, so there is nothing to fix.
 * - a problem (`problem: true`, the pipeline fails them with the reason): the item's files are missing on disk, the
 *   folder has audio files but none could be read (corrupt or unsupported), or it has no audio and no ebook at all.
 *
 * Audio that is there but excluded from playback by the user is neither: the pipeline skips it, and the reason says so.
 *
 * @typedef {'missing'|'not-book'|'ebook-only'|'audio-unreadable'|'audio-excluded'|'no-media'} SkipCode
 * @typedef {{code: SkipCode, applicable: boolean, problem: boolean, reason: string}} Applicability
 */

/** codes the pipeline has nothing to do for, by design (never a warning) */
const NOT_APPLICABLE = Object.freeze(['not-book', 'ebook-only'])

function extOf(file) {
  const meta = file?.metadata || {}
  const ext = meta.ext || (meta.filename ? Path.extname(meta.filename) : '') || (meta.path ? Path.extname(meta.path) : '')
  return String(ext).replace(/^\./, '').toLowerCase()
}

function plural(n, one, many) {
  return `${n} ${n === 1 ? one : many}`
}

/**
 * @param {Object} libraryItem - LibraryItem model (or its plain shape) with `media` (Book) and `libraryFiles`
 * @returns {Applicability|null} null when the pipeline can process the item
 */
function pipelineApplicability(libraryItem) {
  if (!libraryItem) return { code: 'missing', applicable: true, problem: true, reason: 'the library item no longer exists' }
  if (libraryItem.isMissing) return { code: 'missing', applicable: true, problem: true, reason: "the item's files are missing on disk" }
  const isBook = libraryItem.isBook ?? libraryItem.mediaType === 'book'
  if (!isBook) return { code: 'not-book', applicable: false, problem: false, reason: 'not a book: the auto pipeline only processes books' }

  const media = libraryItem.media || {}
  const audioFiles = Array.isArray(media.audioFiles) ? media.audioFiles : []
  const included = audioFiles.filter((af) => !af.exclude)
  if (included.length) return null

  const libraryFiles = Array.isArray(libraryItem.libraryFiles) ? libraryItem.libraryFiles : []
  const audioOnDisk = libraryFiles.filter((f) => globals.SupportedAudioTypes.includes(extOf(f)))
  const hasEbook = !!media.ebookFile || libraryFiles.some((f) => globals.SupportedEbookTypes.includes(extOf(f)))

  if (audioFiles.length) {
    return { code: 'audio-excluded', applicable: true, problem: false, reason: `every audio file is excluded from playback (${plural(audioFiles.length, 'file', 'files')})` }
  }
  if (audioOnDisk.length) {
    return {
      code: 'audio-unreadable',
      applicable: true,
      problem: true,
      reason: `no playable audio: ${plural(audioOnDisk.length, 'audio file', 'audio files')} in the folder could not be read (corrupt or unsupported)`
    }
  }
  if (hasEbook) return { code: 'ebook-only', applicable: false, problem: false, reason: 'ebook only, no audio: matching and chapters do not apply' }
  return { code: 'no-media', applicable: true, problem: true, reason: 'no audio files and no ebook in the item folder' }
}

/** @param {SkipCode|null|undefined} code */
function isNotApplicable(code) {
  return NOT_APPLICABLE.includes(code)
}

module.exports = { pipelineApplicability, isNotApplicable, NOT_APPLICABLE }
