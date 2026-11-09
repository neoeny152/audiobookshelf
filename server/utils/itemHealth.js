/**
 * Book health (fork only, pure, no I/O): what is probably wrong with a book's length, match and chapters, and the
 * step that comes first in fixing it. Uses only what is stored: seek index measurements on the audio files and the
 * auto pipeline's last state (its match scores and Audible chapter source).
 */

const { getTotalDrift, getDrift, needsRepair } = require('./mp3SeekIndex')
const chapterPlan = require('./autoPipeline/chapterPlan')
const { releaseParts, incompleteAudio } = require('./autoPipeline/audioCompleteness')

const LOW_CONFIDENCE_REASONS = new Set(['low-confidence', 'ambiguous'])
/** what a spot-check proposal puts right (chapters-coarse never comes with a near list: that is another edition) */
const SPOT_CHECK_COVERS = new Set(['chapters-from-files', 'chapters-count', 'chapters-length'])

function round1(v) {
  return Math.round(v * 10) / 10
}

/**
 * @param {Object} params
 * @param {import('../models/LibraryItem')} params.libraryItem - expanded book item
 * @param {Object|null} params.pipelineState - AutoPipelineManager state of the item
 * @param {Object[]} params.scannerChapters - chapters the scanner would make of the audio files
 * @param {boolean} params.processing - a seek index task is queued or running for the item
 * @param {{available: boolean, autoRepair: boolean, minConfidence: number}} params.autoFix
 */
function getItemHealth({ libraryItem, pipelineState, scannerChapters, processing, autoFix }) {
  const media = libraryItem.media
  const audioFiles = media.includedAudioFiles
  const stored = media.duration || 0
  const { drift, unmeasured } = getTotalDrift(audioFiles)
  const flagged = audioFiles.filter((af) => needsRepair(af))

  const pipelineMatch = pipelineState?.match?.result && pipelineState.match.result !== 'matched' ? pipelineState.match : null
  const match = {
    asin: media.asin || null,
    confidence: pipelineMatch?.confidence ?? null,
    reason: pipelineMatch?.reason ?? null,
    // the book is on Audible, but only in editions whose runtime does not fit this audio
    ...(pipelineMatch?.reason === 'other-edition' && pipelineMatch.edition ? { edition: pipelineMatch.edition } : {})
  }

  const current = media.chapters || []
  const kind = chapterPlan.classifyChapters(current, scannerChapters, pipelineState?.chapters?.appliedHash)
  const source = pipelineState?.chapters?.source
  // the pipeline fell back to the book's own chapters because the Audible edition's runtime does not fit this audio:
  // that edition's chapter count is not this audio's, it only says how finely the book is divided (see COARSE_FACTOR)
  const otherEdition = source?.kind === 'scanner' && source.fallbackFrom === 'mismatch'
  const audible =
    source?.asin && source.asin === media.asin && source.chapters
      ? {
          count: source.chapters,
          runtimeSec: source.runtimeSec,
          ...(otherEdition ? { edition: 'mismatch', diffSec: source.diffSec ?? null, groups: source.groups ?? source.chapters } : {})
        }
      : null
  // the audio is a part of the book, the other part(s) missing (audioCompleteness): the match found the book's edition
  // far longer than the files, or the chapters step fell back from such an edition's chapters (an ASIN set before)
  const incomplete = audioFiles.length ? audioIncompleteOf(media, pipelineMatch, audible, stored + drift) : null
  if (incomplete) match.incomplete = incomplete
  // a fully checked proposal from a near Audible list waits for the owner's spot check (chapterPlan.spotCheck), made
  // for exactly these chapters: what it would put right is reported as that, not as problems nobody is handling
  const spot = pipelineState?.status === 'needs-review' && pipelineState.chapters?.result === 'needs-review' ? pipelineState.chapters.spotCheck : null
  const spotCheck =
    spot && spot.currentHash && spot.currentHash === chapterPlan.chaptersHash(current)
      ? { why: spot.why || 'source-near', diffSec: typeof spot.diffSec === 'number' ? round1(spot.diffSec) : null, count: pipelineState.chapters.count ?? null }
      : null
  const chapters = {
    count: current.length,
    kind,
    end: current.length ? current[current.length - 1].end : null,
    audible,
    ...(spotCheck ? { spotCheck } : {})
  }

  const issues = []
  if (incomplete) {
    // no match and no chapter tool can fix it, the missing audio has to be added; the match and the chapters are judged
    // again once it is (the files change, the pipeline runs again)
    if (flagged.length && !libraryItem.isFile) issues.push('seek-index')
    issues.push('audio-incomplete', 'chapters-unverified')
  } else if (audioFiles.length) {
    // a single-file item is never repaired (as on the Tools page): its chapters stay blocked, there is nothing to offer
    if (flagged.length && !libraryItem.isFile) issues.push('seek-index')
    if (!match.asin) issues.push(match.edition ? 'other-edition' : LOW_CONFIDENCE_REASONS.has(match.reason) ? 'low-confidence' : 'unmatched')
    if (kind === 'scanner' || kind === 'none') issues.push('chapters-from-files')
    if (chapters.end !== null && Math.abs(chapters.end - (stored + drift)) > chapterPlan.NEAR_SEC) issues.push('chapters-length')
    if (audible?.edition === 'mismatch') {
      // the file chapters are the book's parts or its files, not its chapters
      if (chapterPlan.coarserThanEdition(chapters.count, audible.groups)) issues.push('chapters-coarse')
    } else if (audible && audible.count !== chapters.count) issues.push('chapters-count')
    if (kind !== 'pipeline') issues.push('chapters-unverified')
    if (spotCheck) {
      // the proposal replaces the file chapters with Audible's (its count, ending at the audio's end)
      const covered = issues.filter((i) => SPOT_CHECK_COVERS.has(i))
      if (covered.length) spotCheck.covers = covered
      const rest = issues.filter((i) => !SPOT_CHECK_COVERS.has(i) && i !== 'chapters-unverified')
      issues.splice(0, issues.length, ...rest, 'chapters-spot-check', ...(kind !== 'pipeline' ? ['chapters-unverified'] : []))
    }
  }
  let next = null
  if (issues.includes('seek-index')) next = 'repair'
  else if (issues.includes('unmatched') || issues.includes('low-confidence') || issues.includes('other-edition')) next = 'match'
  // audio-incomplete: no step of the pipeline or the chapter editor comes next, the missing audio does
  else if (issues.includes('audio-incomplete')) next = null
  else if (issues.includes('chapters-spot-check')) next = 'spot-check'
  else if (issues.some((i) => i.startsWith('chapters-'))) next = 'chapters'

  return {
    libraryItemId: libraryItem.id,
    duration: { stored, drift: round1(drift), unmeasured },
    seekIndex: { needsRepairCount: flagged.length, maxDrift: round1(flagged.reduce((max, af) => Math.max(max, Math.abs(getDrift(af))), 0)), processing },
    match,
    chapters,
    issues,
    next,
    autoFix
  }
}

/**
 * The audio is incomplete: the match step said so (state.match.incomplete, while the book has no ASIN), or the chapters
 * step fell back from the book's ASIN's Audible chapters because that edition runs far longer than the audio and the
 * files leave a part out.
 *
 * @returns {Object|null} incompleteAudio
 */
function audioIncompleteOf(media, pipelineMatch, audible, audioSec) {
  if (pipelineMatch?.reason === 'audio-incomplete' && pipelineMatch.incomplete) return media.asin ? null : pipelineMatch.incomplete
  if (audible?.edition !== 'mismatch' || !(audible.runtimeSec > 0) || !(audioSec > 0)) return null
  const runtimeMin = audible.runtimeSec / 60
  const audioMin = audioSec / 60
  const edition = { asin: media.asin, title: media.title || '', narrator: null, durationMin: runtimeMin, durationDiffPct: ((runtimeMin - audioMin) / audioMin) * 100 }
  return incompleteAudio({ durationSec: audioSec }, edition, releaseParts(media.includedAudioFiles, media.title))
}

module.exports = { getItemHealth }
