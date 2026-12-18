// tests: the figures a problem page tells the reader match the judge file that grades the design
// Why this test exists: the pages once said 20 thousand requests a second while the judge tested 4,000, so a reader sized a design for a load the judge never
// sends. The statement and the judge are two files kept by hand; this fails the build when one moves without the other.
const { test } = require('node:test')
const assert = require('node:assert')
const path = require('path')
const { loadArticles } = require('../services/articleStore')
const { loadProblems } = require('../services/problemStore')
const { loadJudges } = require('../services/judgeStore')
// the file's own stress test, or the generic default when it has none
const { scaleOf } = require('../judge/core/generic')

const contentRoot = path.join(__dirname, '..', '..', 'content')
const problemStore = loadProblems(path.join(contentRoot, 'problems'), loadArticles(path.join(contentRoot, 'articles')))
const judgeStore = loadJudges(path.join(contentRoot, 'judges'), problemStore)

// every row of a problem's "numbers" blocks, as { label, value }
const rowsOf = (problem) => problem.sections.flatMap((s) => s.blocks.filter((b) => b.t === 'numbers').flatMap((b) => b.items))
// "1,000 requests a second" -> 1000; "2 seconds" -> 2000 ms; "300 ms" -> 300. NaN for any other wording, so a reworded row fails loudly instead of passing unchecked
const toNumber = (v) => Number(v.match(/^[\d,]+/)[0].replace(/,/g, ''))
const toMs = (v) => (/\bms$/.test(v) ? toNumber(v) : /\bseconds?$/.test(v) ? toNumber(v) * 1000 : NaN)

for (const [slug, { data: judge }] of judgeStore.bySlug) {
  const rows = rowsOf(problemStore.bySlug.get(slug).data)

  // Intent: the page's peak traffic is the judge's peakRps, the number every function's load is derived from (JUDGE.md 5.5)
  test(`${slug}: the page's peak traffic equals the judge's peakRps`, () => {
    const peak = rows.filter((r) => r.label === 'Peak traffic')
    assert.equal(peak.length, 1, 'exactly one "Peak traffic" row')
    assert.match(peak[0].value, /^[\d,]+ requests a second$/)
    assert.equal(toNumber(peak[0].value), judge.traffic.peakRps)
  })

  // Intent: the latency targets the page promises are the judge's, each one stated once and none invented
  test(`${slug}: the page's latency targets are the judge's, function by function`, () => {
    const stated = rows.filter((r) => /latency$/.test(r.label)).map((r) => toMs(r.value))
    assert.ok(stated.every(Number.isFinite), 'every latency row is written as "N ms" or "N seconds"')
    const judged = [...new Set(judge.functions.map((f) => f.latencyMs))]
    assert.deepEqual([...stated].sort((a, b) => a - b), judged.sort((a, b) => a - b))
  })

  // Intent: the headroom the page asks for is the judge's stress bar (the generic default of 2 x when the file sets none, JUDGE.md 8.9)
  test(`${slug}: the page's headroom equals the judge's stress bar`, () => {
    const bar = scaleOf(judge).find((t) => t.kind === 'stress').minHeadroom
    const row = rows.find((r) => r.label === 'Headroom')
    assert.ok(row, 'a "Headroom" row')
    assert.equal(toNumber(row.value), bar)
  })
}
