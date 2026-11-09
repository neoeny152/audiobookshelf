/**
 * Audio that is only part of a book (fork only, pure, no I/O).
 *
 * A book's files sometimes hold only one part of a multi-part release: "Nemesis Games (Unabridged) Part 2 - 001.mp3"
 * to "- 027.mp3", 471 min, where Audible's edition runs 1086 min and part 1 is nowhere in the folder. No match and no
 * chapter list can fit such audio, and neither is wrong: the files are. The pipeline then says so ("audio incomplete,
 * 471 of 1086 min, part 1 missing") instead of a low-confidence match, so the person knows to add the missing audio.
 *
 * Two independent signs must agree before audio is called incomplete:
 * - the files say which part they are, and a part is missing: every included file names a part or disc number of the
 *   same kind (in its file name, else its album tag, else its disc tag), and the numbers present leave a gap from 1 to
 *   the highest one (or to the total a tag names, "Disc 2/3"). A book whose files are its parts, all present
 *   ("Black Ice-Part01" to "-Part10"), or whose files do not all name one, is never incomplete;
 * - the book's edition on Audible (same title, author and language; only its runtime differs) runs longer than the
 *   audio by more than the edition cap (15 %), so the runtime is not another reading of the same text.
 * A part number that is the book's own name ("Dune: Part 2", every file "Dune Part 2 - 01") is not a part of a release.
 */

const { CAPS } = require('./matchScore')

/** a part or disc label and its number: "Part 2", "Part01", "pt.3", "CD 2", "Disc 1 of 3", "Teil 2" */
const LABEL_RE = /(?<![a-z\d])(part|pt|teil|parte|partie|disc|disk|cd)[\s._-]*(\d{1,2})(?:\s*(?:of|von|di|de|sur|\/)\s*(\d{1,2}))?(?!\d)/i
const KIND = Object.freeze({ part: 'part', pt: 'part', teil: 'part', parte: 'part', partie: 'part', disc: 'disc', disk: 'disc', cd: 'disc' })

/** at most this many parts are reported missing (a number of 40 is a file number, not a part of a release) */
const MAX_PARTS = 20

function stripExt(name) {
  return String(name || '').replace(/\.[a-z0-9]{2,4}$/i, '')
}

/**
 * @param {string} text
 * @returns {{kind: 'part'|'disc', number: number, total: number|null}|null}
 */
function labelIn(text) {
  const m = String(text || '').match(LABEL_RE)
  if (!m) return null
  const total = m[3] ? Number(m[3]) : null
  return { kind: KIND[m[1].toLowerCase()], number: Number(m[2]), total: total && total >= Number(m[2]) ? total : null }
}

/** "2/3", "2", " 02 / 03 ": the disc tag; 0 and unparsable tags are none */
function discTag(value) {
  const m = String(value ?? '').match(/^\s*(\d{1,2})\s*(?:\/\s*(\d{1,2}))?\s*$/)
  if (!m || Number(m[1]) < 1) return null
  const total = m[2] ? Number(m[2]) : null
  return { kind: 'disc', number: Number(m[1]), total: total && total >= Number(m[1]) ? total : null }
}

/** every file's label from one field, or null when a file has none there or the kinds differ */
function labelsFrom(audioFiles, read) {
  const labels = audioFiles.map(read)
  if (!labels.length || labels.some((l) => !l) || labels.some((l) => l.kind !== labels[0].kind)) return null
  return labels
}

/**
 * The parts of a release the item's audio files say they are, and the ones missing.
 *
 * @param {Object[]} audioFiles - included audio files ({metadata: {filename}, metaTags: {tagAlbum, tagDisc}})
 * @param {string} [title] - the book's title: a part number it names is the book's own name, not a part of a release
 * @returns {{kind: 'part'|'disc', source: 'filename'|'album'|'disc-tag', present: number[], missing: number[], total: number|null}|null}
 *   null when the files do not all name a part
 */
function releaseParts(audioFiles, title = '') {
  const files = (Array.isArray(audioFiles) ? audioFiles : []).filter((af) => af && !af.exclude)
  if (!files.length) return null
  let source = 'filename'
  let labels = labelsFrom(files, (af) => labelIn(stripExt(af.metadata?.filename)))
  if (!labels) {
    source = 'album'
    labels = labelsFrom(files, (af) => labelIn(af.metaTags?.tagAlbum))
  }
  if (!labels) {
    source = 'disc-tag'
    labels = labelsFrom(files, (af) => discTag(af.metaTags?.tagDisc))
  }
  if (!labels) return null
  const kind = labels[0].kind
  const own = labelIn(title)
  const present = [...new Set(labels.map((l) => l.number))].sort((a, b) => a - b)
  if (own && own.kind === kind && present.length === 1 && present[0] === own.number) return null
  const totals = labels.map((l) => l.total).filter((t) => t !== null)
  const total = totals.length ? Math.max(...totals) : null
  const last = Math.max(total ?? 0, present[present.length - 1])
  if (last > MAX_PARTS) return null
  const missing = []
  for (let n = 1; n <= last; n++) if (!present.includes(n)) missing.push(n)
  return { kind, source, present, missing, total }
}

/**
 * The audio is part of the book: its files leave a part out (releaseParts) and the book's edition runs longer than the
 * audio by more than the edition cap.
 *
 * @param {{durationSec: number|null}} item - ScoringItem
 * @param {Object|null} edition - scoreCandidate of the book's closest edition (isSameBookOtherRuntime holds)
 * @param {ReturnType<typeof releaseParts>} parts
 * @returns {{asin: string|null, title: string, narrator: string|null, runtimeMin: number, audioMin: number, missingMin: number, parts: {kind: string, present: number[], missing: number[], total: number|null, source: string}}|null}
 */
function incompleteAudio(item, edition, parts) {
  if (!parts?.missing?.length || !edition) return null
  const runtimeMin = edition.durationMin
  const audioMin = item?.durationSec ? item.durationSec / 60 : null
  if (!(runtimeMin > 0) || !(audioMin > 0) || audioMin >= runtimeMin) return null
  if (!(typeof edition.durationDiffPct === 'number' && edition.durationDiffPct > CAPS.EDITION.overPct)) return null
  return {
    asin: edition.asin ?? null,
    title: edition.title || '',
    narrator: edition.narrator ?? null,
    runtimeMin: Math.round(runtimeMin * 10) / 10,
    audioMin: Math.round(audioMin * 10) / 10,
    missingMin: Math.round((runtimeMin - audioMin) * 10) / 10,
    parts: { kind: parts.kind, present: parts.present, missing: parts.missing, total: parts.total, source: parts.source }
  }
}

/** "part 1", "parts 1 and 3", "discs 1, 3 and 4" */
function missingPartsText(parts) {
  const m = parts?.missing || []
  if (!m.length) return ''
  const list = m.length === 1 ? String(m[0]) : `${m.slice(0, -1).join(', ')} and ${m[m.length - 1]}`
  return `${parts.kind}${m.length === 1 ? '' : 's'} ${list}`
}

/** "audio incomplete (471 of 1086 min, part 1 missing)" */
function incompleteText(incomplete) {
  return `audio incomplete (${Math.round(incomplete.audioMin)} of ${Math.round(incomplete.runtimeMin)} min, ${missingPartsText(incomplete.parts)} missing)`
}

module.exports = { releaseParts, incompleteAudio, incompleteText, missingPartsText, MAX_PARTS }
