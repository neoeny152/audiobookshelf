const { expect } = require('chai')

const { getItemHealth } = require('../../../server/utils/itemHealth')
const chapterPlan = require('../../../server/utils/autoPipeline/chapterPlan')

const ASIN = 'B00I2VWW5U'
const FILE_SEC = 1000
const autoFix = { available: true, autoRepair: false, minConfidence: 90 }

function mp3(i, { seek = 'xing', measured = null } = {}) {
  return { index: i + 1, codec: 'mp3', duration: FILE_SEC, mp3SeekIndex: seek, metadata: { size: 10, mtimeMs: 20 }, mp3Measured: measured === null ? null : { duration: measured, size: 10, mtimeMs: 20 } }
}

const scannerChapters = [0, 1].map((i) => ({ title: `part${i}`, start: i * FILE_SEC, end: (i + 1) * FILE_SEC }))
const audibleChapters = [0, 1, 2].map((i) => ({ title: `Chapter ${i}`, start: (i * 2 * FILE_SEC) / 3, end: ((i + 1) * 2 * FILE_SEC) / 3 }))

function health({ files = [mp3(0), mp3(1)], asin = ASIN, chapters = audibleChapters, state = null, isFile = false } = {}) {
  const libraryItem = { id: 'li-1', isFile, media: { includedAudioFiles: files, duration: files.length * FILE_SEC, asin, chapters } }
  return getItemHealth({ libraryItem, pipelineState: state, scannerChapters, processing: false, autoFix })
}

describe('itemHealth', () => {
  it('a matched book with pipeline-applied chapters is healthy', () => {
    const result = health({ state: { match: { result: 'matched', confidence: 97 }, chapters: { appliedHash: chapterPlan.chaptersHash(audibleChapters) } } })
    expect(result).to.include({ libraryItemId: 'li-1', next: null })
    expect(result.issues).to.deep.equal([])
    expect(result.match).to.deep.equal({ asin: ASIN, confidence: null, reason: null })
    expect(result.chapters).to.include({ count: 3, kind: 'pipeline', end: 2000 })
    expect(result.autoFix).to.equal(autoFix)
  })

  it('MP3s off by more than 1 s: seek-index first, drift from the measurements, chapters past the real end', () => {
    const result = health({ files: [mp3(0, { seek: 'none', measured: 1041.24 }), mp3(1, { seek: 'none', measured: 1049.04 })], asin: null, chapters: scannerChapters })
    expect(result.duration).to.deep.equal({ stored: 2000, drift: 90.3, unmeasured: 0 })
    expect(result.seekIndex).to.deep.equal({ needsRepairCount: 2, maxDrift: 49, processing: false })
    expect(result.issues).to.deep.equal(['seek-index', 'unmatched', 'chapters-from-files', 'chapters-length', 'chapters-unverified'])
    expect(result.next).to.equal('repair')
  })

  it('a single-file book is never offered a repair', () => {
    const result = health({ files: [mp3(0, { seek: 'none', measured: 1041.24 })], asin: null, chapters: scannerChapters, isFile: true })
    expect(result.seekIndex.needsRepairCount).to.equal(1)
    expect(result.issues).to.not.include('seek-index')
    expect(result.next).to.equal('match')
  })

  it('an MP3 not measured yet counts as unmeasured, not as needing a repair', () => {
    const result = health({ files: [mp3(0, { seek: 'none' }), mp3(1)] })
    expect(result.duration).to.include({ drift: 0, unmeasured: 1 })
    expect(result.seekIndex.needsRepairCount).to.equal(0)
    expect(result.issues).to.not.include('seek-index')
  })

  it('a low-confidence or ambiguous pipeline match replaces unmatched, with its score', () => {
    for (const reason of ['low-confidence', 'ambiguous']) {
      const result = health({ asin: null, state: { match: { result: 'needs-review', reason, confidence: 85 } } })
      expect(result.match).to.deep.equal({ asin: null, confidence: 85, reason })
      expect(result.issues[0]).to.equal('low-confidence')
      expect(result.next).to.equal('match')
    }
    expect(health({ asin: null, state: { match: { result: 'needs-review', reason: 'no-match', confidence: null } } }).issues[0]).to.equal('unmatched')
  })

  it('the book on Audible only in editions that do not fit the audio: other-edition, with that edition', () => {
    // Pretty Girls: 1200 min of audio read by Kathleen Early, Audible's only English edition (same narrator) 1086 min
    const edition = { asin: 'B0DT4ZPZYG', title: 'Pretty Girls', narrator: 'Kathleen Early', runtimeMin: 1086.36, audioMin: 1200.3, diffPct: 9.5, sameNarrator: 'same', region: 'us' }
    const result = health({ asin: null, state: { match: { result: 'needs-review', reason: 'other-edition', confidence: 75, edition } } })
    expect(result.match).to.deep.equal({ asin: null, confidence: 75, reason: 'other-edition', edition })
    expect(result.issues[0]).to.equal('other-edition')
    expect(result.issues).to.not.include('low-confidence')
    expect(result.next).to.equal('match')
    // matched by hand since: nothing about the match is an issue any more
    expect(health({ asin: 'B0DT4ZPZYG', state: { match: { result: 'needs-review', reason: 'other-edition', confidence: 75, edition } } }).issues).to.not.include('other-edition')
  })

  describe('audio-incomplete (Full Library: Nemesis Games holds only "Part 2", 471 of 1086 min)', () => {
    const named = (names) => names.map((filename, i) => ({ ...mp3(i), metadata: { ...mp3(i).metadata, filename } }))
    const part2 = named(['Book (Unabridged) Part 2 - 001.mp3', 'Book (Unabridged) Part 2 - 002.mp3'])
    const incomplete = { asin: 'B00Y1O1FYG', title: 'Nemesis Games', narrator: 'Jefferson Mays', runtimeMin: 1086, audioMin: 471.3, missingMin: 614.7, parts: { kind: 'part', present: [2], missing: [1], total: null, source: 'filename' }, region: 'us' }

    it('the match step found the audio incomplete: that is the issue, nothing comes next, no match or chapter issue', () => {
      const result = health({ files: part2, asin: null, chapters: scannerChapters, state: { match: { result: 'needs-review', reason: 'audio-incomplete', confidence: 70, incomplete } } })
      expect(result.match).to.deep.equal({ asin: null, confidence: 70, reason: 'audio-incomplete', incomplete })
      expect(result.issues).to.deep.equal(['audio-incomplete', 'chapters-unverified'])
      expect(result.next).to.equal(null)
    })

    it('a seek index repair is still offered first', () => {
      const files = part2.map((f) => ({ ...f, mp3SeekIndex: 'none', mp3Measured: { duration: 1041.24, size: 10, mtimeMs: 20 } }))
      const result = health({ files, asin: null, chapters: scannerChapters, state: { match: { result: 'needs-review', reason: 'audio-incomplete', confidence: 70, incomplete } } })
      expect(result.issues).to.deep.equal(['seek-index', 'audio-incomplete', 'chapters-unverified'])
      expect(result.next).to.equal('repair')
    })

    it('matched by hand since: the stored verdict no longer speaks for the book', () => {
      const result = health({ files: part2, asin: 'B00Y1O1FYG', chapters: scannerChapters, state: { match: { result: 'needs-review', reason: 'audio-incomplete', confidence: 70, incomplete } } })
      expect(result.issues).to.not.include('audio-incomplete')
      expect(result.match).to.not.have.property('incomplete')
    })

    it('an ASIN set before: the chapters step fell back from that edition, far longer, and the files leave part 1 out', () => {
      const source = { kind: 'scanner', fallbackFrom: 'mismatch', asin: ASIN, diffSec: 3000, runtimeSec: 5000, chapters: 40, groups: 40 }
      const result = health({ files: part2, chapters: scannerChapters, state: { chapters: { source } } })
      expect(result.issues).to.deep.equal(['audio-incomplete', 'chapters-unverified'])
      expect(result.match.incomplete).to.deep.include({ asin: ASIN, runtimeMin: 83.3, audioMin: 33.3, parts: { kind: 'part', present: [2], missing: [1], total: null, source: 'filename' } })
      expect(result.next).to.equal(null)
    })

    it('negatives: the same fallback with no part missing, or within the edition cap, stays a chapters issue', () => {
      const source = { kind: 'scanner', fallbackFrom: 'mismatch', asin: ASIN, diffSec: 3000, runtimeSec: 5000, chapters: 40, groups: 40 }
      const whole = named(['Book Part 1.mp3', 'Book Part 2.mp3'])
      expect(health({ files: whole, chapters: scannerChapters, state: { chapters: { source } } }).issues).to.include('chapters-coarse').and.not.include('audio-incomplete')
      const near = { ...source, diffSec: 200, runtimeSec: 2200 }
      expect(health({ files: part2, chapters: scannerChapters, state: { chapters: { source: near } } }).issues).to.not.include('audio-incomplete')
      // a plain low-confidence match on the same files stays low-confidence
      expect(health({ files: part2, asin: null, state: { match: { result: 'needs-review', reason: 'low-confidence', confidence: 70 } } }).issues[0]).to.equal('low-confidence')
    })
  })

  it('chapter count differs from the Audible source the pipeline looked up', () => {
    const state = { chapters: { source: { kind: 'aligned', asin: ASIN, chapters: 50, runtimeSec: 2000 } } }
    const result = health({ state })
    expect(result.chapters.audible).to.deep.equal({ count: 50, runtimeSec: 2000 })
    expect(result.issues).to.deep.equal(['chapters-count', 'chapters-unverified'])
    expect(result.next).to.equal('chapters')
    // an Audible source of another ASIN (matched again since) is not compared
    expect(health({ state, asin: 'B0OTHER001' }).chapters.audible).to.equal(null)
  })

  it('another Audible edition (runtime off, the pipeline checked the file chapters): its count is not compared', () => {
    // Then She Was Gone: the files' 67 chapters, Audible's edition 88 s longer with 73 rows (5 part titles read just
    // before a chapter, 68 places); the pipeline checked the file chapters and applied or kept them
    const files = Array.from({ length: 4 }, (_, i) => ({ title: `00${i + 1}`, start: i * 500, end: (i + 1) * 500 }))
    const source = { kind: 'scanner', fallbackFrom: 'mismatch', asin: ASIN, diffSec: 87.854, runtimeSec: 2087.854, chapters: 5, groups: 4 }
    const state = { chapters: { result: 'kept', reason: 'already-correct', appliedHash: chapterPlan.chaptersHash(files), source } }
    const result = health({ chapters: files, state })
    expect(result.issues).to.deep.equal([])
    expect(result.next).to.equal(null)
    expect(result.chapters.kind).to.equal('pipeline')
    expect(result.chapters.audible).to.deep.equal({ count: 5, runtimeSec: 2087.854, edition: 'mismatch', diffSec: 87.854, groups: 4 })
  })

  it('file chapters that are an aligned Audible list, checked and kept: healthy', () => {
    // We'll Prescribe You a Cat: 7 embedded chapters, Audible's list 3 ms off, kept as already correct
    const source = { kind: 'aligned', asin: ASIN, variant: 'raw', diffSec: 0.003, runtimeSec: 2 * FILE_SEC + 0.003, chapters: 2 }
    const kept = { result: 'kept', reason: 'already-correct', current: 'scanner', source }
    const result = health({ chapters: scannerChapters, state: { chapters: { ...kept, appliedHash: chapterPlan.chaptersHash(scannerChapters) } } })
    expect(result.issues).to.deep.equal([])
    expect(result.chapters.kind).to.equal('pipeline')
    // a state from before kept chapters were recorded (no appliedHash): still the files' until the next run
    expect(health({ chapters: scannerChapters, state: { chapters: { ...kept, appliedHash: null } } }).issues).to.deep.equal(['chapters-from-files', 'chapters-unverified'])
    // edited by a person after the check: no longer the pipeline's
    const edited = scannerChapters.map((c, i) => (i === 1 ? { ...c, title: 'Part Two' } : c))
    const after = health({ chapters: edited, state: { chapters: { ...kept, appliedHash: chapterPlan.chaptersHash(scannerChapters) } } })
    expect(after.chapters.kind).to.equal('user')
    expect(after.issues).to.deep.equal(['chapters-unverified'])
  })

  it('another Audible edition, file chapters not checked yet: they come from the files, the count is not compared', () => {
    const source = { kind: 'scanner', fallbackFrom: 'mismatch', asin: ASIN, diffSec: 62.04, runtimeSec: 2062.04, chapters: 3, groups: 3 }
    const result = health({ chapters: scannerChapters, state: { chapters: { result: 'needs-review', source } } })
    expect(result.issues).to.deep.equal(['chapters-from-files', 'chapters-unverified'])
  })

  it('file chapters much coarser than another Audible edition: chapters-coarse, even when checked and kept', () => {
    // Red Rising: 4 files, one "Part" chapter each, all four starts confirmed; Audible's edition (83 s off) has 50 chapters
    const parts = scannerChapters
    const source = { kind: 'scanner', fallbackFrom: 'mismatch', asin: ASIN, diffSec: 83.047, runtimeSec: 2083.047, chapters: 50, groups: 50 }
    const state = { chapters: { result: 'kept', reason: 'already-correct', appliedHash: chapterPlan.chaptersHash(parts), source } }
    const result = health({ chapters: parts, state })
    expect(result.issues).to.deep.equal(['chapters-coarse'])
    expect(result.next).to.equal('chapters')
    // a state from before the place count was stored uses the row count
    const old = { chapters: { ...state.chapters, source: { ...source, groups: undefined } } }
    expect(health({ chapters: parts, state: old }).issues).to.deep.equal(['chapters-coarse'])
    // twice as many places is coarse, fewer is another edition's split
    expect(health({ chapters: parts, state: { chapters: { ...state.chapters, source: { ...source, groups: 4 } } } }).issues).to.deep.equal(['chapters-coarse'])
    expect(health({ chapters: parts, state: { chapters: { ...state.chapters, source: { ...source, groups: 3 } } } }).issues).to.deep.equal([])
  })

  it('a book without chapters, or without audio', () => {
    expect(health({ chapters: [] }).issues).to.deep.equal(['chapters-from-files', 'chapters-unverified'])
    expect(health({ chapters: [] }).chapters).to.include({ kind: 'none', end: null })
    expect(health({ files: [], asin: null, chapters: [] }))
      .to.include({ next: null })
      .and.to.have.property('issues')
      .that.deep.equals([])
  })
  describe('spot check (a fully checked proposal from a near Audible list)', () => {
    // Half His Age / The Silent Companions: the file chapters stay until the owner looks at the near list's proposal
    const source = { kind: 'near', asin: ASIN, diffSec: 22.67, runtimeSec: 2022.67, chapters: 3 }
    const waiting = (over = {}) => ({
      status: 'needs-review',
      chapters: { result: 'needs-review', reason: 'spot-check', current: 'scanner', count: 3, source, spotCheck: { why: 'source-near', diffSec: 22.67, variant: 'debranded', currentHash: chapterPlan.chaptersHash(scannerChapters) }, ...over }
    })

    it('replaces what the proposal puts right with chapters-spot-check, next step the spot check', () => {
      const before = health({ chapters: scannerChapters, state: { ...waiting(), chapters: { ...waiting().chapters, spotCheck: undefined } } })
      expect(before.issues).to.deep.equal(['chapters-from-files', 'chapters-count', 'chapters-unverified'])
      const result = health({ chapters: scannerChapters, state: waiting() })
      expect(result.issues).to.deep.equal(['chapters-spot-check', 'chapters-unverified'])
      expect(result.next).to.equal('spot-check')
      expect(result.chapters.spotCheck).to.deep.equal({ why: 'source-near', diffSec: 22.7, count: 3, covers: ['chapters-from-files', 'chapters-count'] })
    })

    it('a match or seek index problem still comes first', () => {
      const result = health({ files: [mp3(0, { seek: 'none', measured: 1041.24 }), mp3(1)], chapters: scannerChapters, state: waiting() })
      expect(result.issues).to.deep.equal(['seek-index', 'chapters-spot-check', 'chapters-unverified'])
      expect(result.next).to.equal('repair')
    })

    it('not once the chapters changed since, or the review is over, or for a proposal that is not a spot check', () => {
      const edited = scannerChapters.map((c, i) => (i === 1 ? { ...c, start: c.start + 5 } : c))
      expect(health({ chapters: edited, state: waiting() }).issues).to.deep.equal(['chapters-count', 'chapters-unverified'])
      for (const state of [{ ...waiting(), status: 'done' }, waiting({ result: 'rejected' }), waiting({ spotCheck: undefined }), waiting({ spotCheck: { why: 'source-near', diffSec: 9 } })]) {
        const result = health({ chapters: scannerChapters, state })
        expect(result.issues).to.not.include('chapters-spot-check')
        expect(result.chapters).to.not.have.property('spotCheck')
      }
    })
  })
})
