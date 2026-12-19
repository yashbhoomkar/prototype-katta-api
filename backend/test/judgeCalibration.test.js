// Calibration of the two real judge files (JUDGE.md 8.4, step 5): content/judges/*.json judged against designs known to be right and known to be wrong
// Why this test exists: a judge file with a cap that is too tight rejects a good design, one that is too loose accepts a bad one, and a hidden test nobody can fail
// guards nothing; so every problem ships a reference design, the starting design and wrong designs with the verdict and test each must get, and CI keeps all of
// them true whenever a judge file, a cap or the judge itself changes.
const test = require('node:test')
const assert = require('node:assert/strict')
const path = require('path')
const { loadArticles } = require('../services/articleStore')
const { loadProblems } = require('../services/problemStore')
const { loadJudges } = require('../services/judgeStore')
const { publicJudge } = require('../models/Judge')
const { runDesign, raiseToCaps } = require('./calibration/kit')
const { scaleOf, genericTests } = require('../judge/core/generic')

const contentRoot = path.join(__dirname, '..', '..', 'content')
const articleStore = loadArticles(path.join(contentRoot, 'articles'))
const problemStore = loadProblems(path.join(contentRoot, 'problems'), articleStore)
// the real files, loaded the way the server loads them (a bad one stops here, naming the field)
const judgeStore = loadJudges(path.join(contentRoot, 'judges'), problemStore)

const PROBLEMS = [require('./calibration/orderStatus'), require('./calibration/restaurantSearch'), require('./calibration/urlShortener'), require('./calibration/pasteBin'), require('./calibration/rateLimiter'), require('./calibration/newsFeed'), require('./calibration/notificationSender'), require('./calibration/imageServing'), require('./calibration/leaderboard'), require('./calibration/ticketBooking'), require('./calibration/chatMessageStore'), require('./calibration/indVsPakLiveScore')]

// the full judge file of a problem: a fresh copy, so no test can change another's
const judgeOf = (slug) => structuredClone(judgeStore.bySlug.get(slug).data)
// the scale tests the judge runs: the file's own, or the generic five when it has none (JUDGE.md 8.9)
const stress = (judge) => scaleOf(judge).find((t) => t.kind === 'stress')
const failedId = (r) => (r.failed ? r.failed.id : undefined)

// the reference canvas with a wrong design's change applied
const canvasOf = (p, w) => {
  const c = p.canvas()
  if (w.canvas) w.canvas(c)
  return c
}

// Intent: every problem the site ships has a judge (so Submit works on the real site), no more and no fewer
test('every problem of the site has a judge file', () => {
  assert.deepEqual([...judgeStore.bySlug.keys()].sort(), [...problemStore.bySlug.keys()].sort())
  assert.deepEqual(PROBLEMS.map((p) => p.slug).sort(), [...judgeStore.bySlug.keys()].sort(), 'each judge file has calibration designs')
})

for (const p of PROBLEMS) {
  // Intent: the reference is the anchor of the whole file: Accepted, nothing for the reader to fix (no hint, so no clamped setting either), every scale test passed,
  // and a stress score at least the judge's own minHeadroom
  test(`${p.slug}: the reference design is Accepted on Submit, with no hint and every test passed`, async () => {
    const judge = judgeOf(p.slug)
    const r = await runDesign({ judge, canvas: p.canvas(), files: p.files(), lookup: p.lookup })
    assert.equal(r.verdict, 'Accepted', `${r.message}`)
    assert.deepEqual(r.hints, [])
    assert.equal(r.passed, r.total)
    assert.equal(r.hiddenPassed, true)
    assert.ok(r.scale.tests.every((t) => t.status === 'passed'), JSON.stringify(r.scale.tests))
    assert.ok(r.scale.score.headroom >= stress(judge).minHeadroom, JSON.stringify(r.scale.score))
  })

  // Intent: the judge never forces one answer (JUDGE.md 8.4): every correct design a problem lists, however it differs from the reference (other codes, one server
  // or two, another cache design, folders or flat files), is Accepted with no hint and every test passed, and keeps the stress bar
  for (const c of p.CORRECT || []) {
    test(`${p.slug}: correct design "${c.id}" is Accepted on Submit, with no hint and every test passed`, async () => {
      const judge = judgeOf(p.slug)
      const canvas = p.canvas()
      if (c.canvas) c.canvas(canvas)
      const r = await runDesign({ judge, canvas, files: p.files(c.files), lookup: p.lookup })
      assert.equal(r.verdict, 'Accepted', `${c.why}: ${r.message} ${JSON.stringify(r.errors || [])}`)
      assert.deepEqual(r.hints, [])
      assert.equal(r.passed, r.total)
      assert.equal(r.hiddenPassed, true)
      assert.ok(r.scale.tests.every((t) => t.status === 'passed'), JSON.stringify(r.scale.tests))
      assert.ok(r.scale.score.headroom >= stress(judge).minHeadroom, JSON.stringify(r.scale.score))
    })
  }

  // Intent: "with room" (JUDGE.md 8.3.1): Run shows the exact figure, and it must be well above the bar, or a small change to a teaching number would flip the verdict
  test(`${p.slug}: the reference holds clearly more than the stress bar, and every part is within the caps`, async () => {
    const judge = judgeOf(p.slug)
    const r = await runDesign({ judge, canvas: p.canvas(), files: p.files(), lookup: p.lookup, mode: 'run' })
    assert.equal(r.verdict, 'Accepted')
    const headroom = r.scale.tests.find((t) => t.kind === 'stress').headroom
    assert.ok(headroom >= stress(judge).minHeadroom * 1.5, `the reference holds ${headroom} x, the bar is ${stress(judge).minHeadroom} x`)
    const caps = judge.caps
    for (const n of p.canvas().nodes) {
      for (const key of ['instances', 'maxInstances', 'replicas', 'shards', 'nodes', 'partitions']) {
        if (n.props && n.props[key] !== undefined) assert.ok(n.props[key] <= caps[key], `${n.id}.${key} = ${n.props[key]} is over the cap ${caps[key]}`)
      }
    }
  })

  // Intent: Run works from the public judge (what the browser is given), and gives the same verdict as Submit for a design that is right
  test(`${p.slug}: Run from the public judge file accepts the reference and runs no hidden test`, async () => {
    const judge = publicJudge(judgeOf(p.slug))
    const r = await runDesign({ judge, canvas: p.canvas(), files: p.files(), lookup: p.lookup, mode: 'run' })
    assert.equal(r.verdict, 'Accepted')
    assert.equal(r.hiddenPassed, false)
    assert.ok(r.results.every((x) => !x.hidden))
  })

  // Intent: JUDGE.md 8.4 "the same submission twice gives the same result": nothing in the verdict, the results, the scale figures or the hints may depend on the run
  test(`${p.slug}: the same submission twice gives the same result`, async () => {
    const judge = judgeOf(p.slug)
    const a = await runDesign({ judge, canvas: p.canvas(), files: p.files(), lookup: p.lookup })
    const b = await runDesign({ judge, canvas: p.canvas(), files: p.files(), lookup: p.lookup })
    assert.deepEqual(a, b)
    const w = p.WRONG.find((x) => x.expect.test && x.id.includes('cache'))
    const c = await runDesign({ judge, canvas: canvasOf(p, w), files: p.files(w.files), lookup: p.lookup })
    const d = await runDesign({ judge, canvas: canvasOf(p, w), files: p.files(w.files), lookup: p.lookup })
    assert.deepEqual(c, d)
  })

  // Intent: the starting design (the reference canvas with every file as its template) is not an answer: it must not pass
  test(`${p.slug}: the starting design fails`, async () => {
    const judge = judgeOf(p.slug)
    const r = await runDesign({ judge, canvas: p.canvas(), files: p.startingFiles(judge), lookup: p.lookup })
    // its services are still their templates, so it has no code: the HLD judge judges its canvas (the reference's), which passes, but never as Accepted (JUDGE.md 5.7)
    assert.equal(r.hld, true)
    assert.equal(r.verdict, 'Design Accepted')
    assert.notEqual(r.verdict, 'Accepted')
  })

  // Intent: each wrong design gets exactly its verdict and, when a test decides it, exactly that test: a hidden test no wrong design trips is a test that guards nothing
  for (const w of p.WRONG) {
    test(`${p.slug}: wrong design "${w.id}" gets ${w.expect.verdict}${w.expect.test ? ` on ${w.expect.test}` : ''}`, async () => {
      const judge = judgeOf(p.slug)
      // a wrong design may come with a problem that tunes its own generic tests (JUDGE.md 8.9), when the design is wrong only under that tuning
      if (w.judge) w.judge(judge)
      const r = await runDesign({ judge, canvas: canvasOf(p, w), files: p.files(w.files), lookup: p.lookup })
      assert.equal(r.verdict, w.expect.verdict, `${w.why}: ${r.message}`)
      if (w.expect.test) assert.equal(failedId(r), w.expect.test, r.message)
      if (w.atCaps) {
        // Intent: a design wrong by its shape must not be rescued by a bigger setting: with every setting at the cap it fails the same way
        const big = await runDesign({ judge, canvas: raiseToCaps(canvasOf(p, w), judge.caps, p.lookup), files: p.files(w.files), lookup: p.lookup })
        assert.equal(big.verdict, w.expect.verdict, `at the caps: ${big.message}`)
        assert.equal(failedId(big), w.expect.test, `at the caps: ${big.message}`)
      }
    })
  }

  // Intent: every hidden correctness test must be the very test some wrong design is stopped by, so none is there for show; the ones that cannot be reached by a
  // sensible wrong design are named here with the reason, so a new hidden test without a wrong design is a decision and not an oversight
  test(`${p.slug}: every hidden correctness test is failed by a wrong design, or says why not`, () => {
    const judge = judgeOf(p.slug)
    const caught = new Set(p.WRONG.map((w) => w.expect.test))
    const unguarded = judge.correctness.filter((t) => t.hidden && !caught.has(t.id)).map((t) => t.id)
    assert.deepEqual(unguarded.sort(), Object.keys(p.UNGUARDED).sort(), 'a hidden test that no wrong design fails must be listed in UNGUARDED with its reason')
  })

  // Intent: the same exactness for the judge's own tests (JUDGE.md 8.9): every kind it derives for this problem is the one some wrong design is stopped by, or
  // is named in UNGUARDED_GENERIC with the reason, so a problem that gains a marker (a new idempotent function, an at-least-once topic) without a wrong design to match is a decision
  test(`${p.slug}: every kind of generic test is failed by a wrong design, or says why not`, () => {
    const judge = judgeOf(p.slug)
    const derived = genericTests(judge, judge.correctness.filter((t) => !t.hidden))
    const kindOf = (id) => id.split('-')[1]
    const caught = new Set(p.WRONG.map((w) => w.expect.test).filter((id) => id && id.startsWith('generic-')).map(kindOf))
    const kinds = [...new Set(derived.map((t) => kindOf(t.id)))].map((k) => (k === 'flush' ? 'cacheFlush' : k))
    const unguarded = kinds.filter((k) => !caught.has(k === 'cacheFlush' ? 'flush' : k))
    assert.deepEqual(unguarded.sort(), Object.keys(p.UNGUARDED_GENERIC).sort(), 'a kind of generic test that no wrong design fails must be listed in UNGUARDED_GENERIC with its reason')
  })
}
