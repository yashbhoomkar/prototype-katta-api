// Correct designs that differ from the reference (JUDGE.md 8.4): every one a problem lists in CORRECT is Accepted
// Why this test exists: the judge never forces one answer. A problem's tests and caps could quietly come to accept only the reference's way (random codes, two kinds of
// server, a cache-aside cache), so each problem keeps designs that choose differently (a counter for the codes, one server with a write-through cache, folders and
// helper files), and CI keeps all of them Accepted whenever a judge file, a cap or the judge itself changes.
// Why a file of its own: the designs run in a process of their own. (A run of every calibration design in one process met a crash inside Node's own JIT compiler,
// in Pyodide's call bridge, with no change to the judge; a separate process runs them as they run alone.)
const test = require('node:test')
const assert = require('node:assert/strict')
const path = require('path')
const { loadArticles } = require('../services/articleStore')
const { loadProblems } = require('../services/problemStore')
const { loadJudges } = require('../services/judgeStore')
const { runDesign } = require('./calibration/kit')
const { scaleOf } = require('../judge/core/generic')

const contentRoot = path.join(__dirname, '..', '..', 'content')
const judgeStore = loadJudges(path.join(contentRoot, 'judges'), loadProblems(path.join(contentRoot, 'problems'), loadArticles(path.join(contentRoot, 'articles'))))

const PROBLEMS = [require('./calibration/urlShortener')]

for (const p of PROBLEMS) {
  // Intent: at least three designs that differ in a real way (the reference counts as one), so "the judge forces no answer" is a fact CI checks
  test(`${p.slug}: at least three correct designs are listed`, () => {
    assert.ok(p.CORRECT.length >= 3, `only ${p.CORRECT.length}`)
    assert.equal(new Set(p.CORRECT.map((c) => c.id)).size, p.CORRECT.length, 'each has its own id')
  })

  for (const c of p.CORRECT) {
    // Intent: a correct design is Accepted on Submit with no hint, every test passed (hidden and scale ones too) and the stress bar held
    test(`${p.slug}: correct design "${c.id}" is Accepted on Submit, with only the hints it names, and every test passed`, async () => {
      const judge = structuredClone(judgeStore.bySlug.get(p.slug).data)
      const canvas = p.canvas()
      if (c.canvas) c.canvas(canvas)
      const r = await runDesign({ judge, canvas, files: p.files(c.files), lookup: p.lookup })
      assert.equal(r.verdict, 'Accepted', `${c.why}: ${r.message} ${JSON.stringify(r.errors || [])}`)
      // a hint is advice and not a verdict: one server for both endpoints is told it could be split, and that is the only hint a design may carry, named in its entry
      assert.deepEqual(r.hints.map((h) => h.code).sort(), (c.hints || []).slice().sort(), JSON.stringify(r.hints))
      assert.equal(r.passed, r.total)
      assert.equal(r.hiddenPassed, true)
      assert.ok(r.scale.tests.every((t) => t.status === 'passed'), JSON.stringify(r.scale.tests))
      assert.ok(r.scale.score.headroom >= scaleOf(judge).find((t) => t.kind === 'stress').minHeadroom, JSON.stringify(r.scale.score))
    })
  }
}
