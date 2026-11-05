#!/usr/bin/env node
// Offline title-shift bench (not part of npm test): real speech from the 2026-10-28 listening check (161 production books, read-only copies),
// titles shifted by +1/-1/+2; scores retitleFromSpeech + evaluatePolicy (worktree code)
const fs = require('fs')
const wt = require('path').join(__dirname, '..')
// folder with vout-<id>.json files ({chapters: [{start, title, before, after}]}), e.g. the unraid project's data/audit/verify
const dir = process.argv[2] || process.env.RETITLE_BENCH_DIR
if (!dir) throw new Error('usage: node scripts/retitle-bench.js <folder with vout-*.json>  (SHOW=1 lists the wrong titles)')
const sp = require(wt + '/server/utils/chapterbotSpeech')
const plan = require(wt + '/server/utils/autoPipeline/chapterPlan')
const tot = {}
const falseShift = []
for (const f of fs.readdirSync(dir).filter((x) => x.startsWith('vout-'))) {
  const d = JSON.parse(fs.readFileSync(dir + '/' + f, 'utf8'))
  const chs = d.chapters || []
  if (chs.length < 5) continue
  const T = chs[chs.length - 1].start + 1800
  const mk = (titles) => chs.map((c, i) => ({ index: i, title: titles[i], proposedStart: c.start, confidence: 'high', reason: 'inside-pause', speech: i ? sp.assessSpeech(titles[i], c.before, c.after) : null, _b: c.before, _a: c.after }))
  const orig = chs.map((c) => c.title)
  const base = mk(orig)
  const heardShare = base.filter((c) => c.speech && c.speech.heading).length / (chs.length - 1)
  const r0 = plan.retitleFromSpeech(base, T)
  if (r0) falseShift.push([f.slice(5, 13), chs.length, r0.offset, r0.rows.filter((x) => x.confident).length, heardShare.toFixed(2)])
  for (const shift of [1, -1, 2]) {
    const list = orig.map((t, i) => orig[i - shift] ?? `Chapter ${i + 1}`)
    const snapCh = mk(list)
    const r = plan.retitleFromSpeech(snapCh, T)
    const key = `shift${shift}`
    const t = (tot[key] ||= { books: 0, eligible: 0, found: 0, wrongOffset: 0, confRows: 0, confRight: 0, confWrongHeard: 0, titlesRightAfter: 0, titlesRightBefore: 0, chapters: 0, apply: 0 })
    t.books++
    const eligible = heardShare >= 0.6
    if (eligible) t.eligible++
    if (r) {
      if (r.offset === -shift) t.found++
      else if (process.env.SHOW) console.log('OFFSET', f.slice(5, 13), shift, r.offset)
      else t.wrongOffset++
    }
    const res = plan.applyRetitle({ complete: true, stats: {}, chapters: snapCh, proposedChapters: snapCh.map((c) => ({ title: c.title, start: c.proposedStart, end: 0 })) }, T)
    const out = res.snap.proposedChapters.map((c) => c.title)
    if (eligible) {
      t.chapters += chs.length
      t.titlesRightBefore += list.filter((x, i) => x === orig[i]).length
      t.titlesRightAfter += out.filter((x, i) => x === orig[i]).length
    }
    for (const row of r ? r.rows.filter((x) => x.confident) : []) {
      t.confRows++
      if (row.to === orig[row.index]) t.confRight++
      else if (row.why === 'heard' || row.why === 'renumbered') {
        t.confWrongHeard++
        if (process.env.SHOW) console.log('WRONG', f.slice(5, 13), shift, row.index, JSON.stringify(row), '| real:', orig[row.index])
      }
    }
    if (plan.evaluatePolicy({ source: 'aligned', snap: res.snap }).apply) t.apply++
  }
}
console.log(JSON.stringify(tot, null, 1))
console.log('false shifts on the real lists:', falseShift.length, JSON.stringify(falseShift))
