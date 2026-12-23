// The pure parts of Submit for LLD: what is accepted as input, what a result may show, what a runner's answer means, and
// the calibration's comparisons.
const test = require('node:test')
const assert = require('node:assert/strict')
const { checkCanvas, checkFiles } = require('../judge2/lld/submit/input')
const { redactResult, MAX_RESULT_BYTES } = require('../judge2/lld/submit/redact')
const { bandText } = require('../judge2/lld/submit/band')
const { outcomeOf } = require('../judge2/lld/submit/outcome')
const { compareDesign, firstDifference, witnessProblems } = require('../judge2/lld/calibrate/compare')
const { hashDrawing } = require('../gates/hldPassed')
const { PROBLEM, design, result } = require('./judge2LldSubmitKit')

// Intent: what is judged is exactly what passed the HLD gate, so checking the drawing never changes its hash
test('the checked drawing hashes like the drawing that was sent', () => {
  const { canvas } = design('correct/sql-cache-aside')
  canvas.parts[2] = { ...canvas.parts[2], name: 'My LB', x: 10, serves: ['GET /links/{code}'] }
  const checked = checkCanvas(canvas).canvas
  assert.equal(hashDrawing(checked), hashDrawing(canvas))
  assert.equal(checked.parts[2].name, undefined)
})

// Intent: canvas settings are spread into a part's spec, so only the ones a simulator reads from the canvas get through
test('unknown settings and sizes are dropped, bad values refused', () => {
  const part = (more) => checkCanvas({ parts: [{ id: 'a', kind: 'server', ...more }], arrows: [] })
  assert.deepEqual(part({ settings: { config: { x: 1 }, statements: [], copies: 5000, trigger: 'http' }, sizes: { copies: 2, other: 9 } }).canvas.parts[0],
    { id: 'a', kind: 'server', sizes: { copies: 2 }, settings: { trigger: 'http' } })
  for (const bad of [{ sizes: { copies: 1.5 } }, { sizes: { copies: -1 } }, { sizes: { copies: 1e9 } }, { settings: { source: { deep: 1 } } }, { serves: [1] }, { file: '../x.py' }, { zone: 5 }]) {
    assert.ok(part(bad).error, JSON.stringify(bad))
  }
  assert.ok(checkCanvas({ parts: new Array(101).fill({ id: 'a', kind: 'server' }), arrows: [] }).error)
  assert.ok(checkCanvas({ parts: [], arrows: new Array(501).fill({ from: 'a', to: 'b' }) }).error)
  assert.ok(checkCanvas({ parts: [], arrows: [{ from: 'a' }] }).error)
  assert.ok(checkCanvas(null).error)
})

// Intent: size and name caps on the reader's files, before anything is stored or sent
test('files: names inside the project, judged kinds only, size caps', () => {
  assert.deepEqual(Object.keys(checkFiles({ 'a.py': 'x', 'b/c.yaml': '', 'd.sql': '', 'e.cql': '' }).files), ['a.py', 'b/c.yaml', 'd.sql', 'e.cql'])
  for (const bad of [{ '../a.py': '' }, { '/a.py': '' }, { 'a.txt': '' }, { __proto__x: '' }, { 'a.py': 5 }, { 'a.py': 'x'.repeat(65 * 1024) }]) {
    assert.ok(checkFiles(bad).error, JSON.stringify(Object.keys(bad)))
  }
  const four = Object.fromEntries([1, 2, 3, 4].map((i) => [`f${i}.py`, 'x'.repeat(60 * 1024)]))
  assert.match(checkFiles(four).error, /together/)
  assert.ok(checkFiles(Object.fromEntries(Array.from({ length: 101 }, (_, i) => [`f${i}.py`, '']))).error)
  assert.ok(checkFiles([]).error)
})

// Intent: 21 section 7.4: a hidden test shows its title; nothing else of it may be stored or sent
test('a failed hidden test keeps its title, outcome, rule and endpoints only', () => {
  const secret = 'SECRET-hidden-input'
  const full = result({ verdict: 'Wrong Answer', stage: 'behaviour' })
  full.results = [{
    id: 'L-S-x', title: 'the title', layer: 'L-S', visibility: 'hidden', status: 'fail', verdict: 'Wrong Answer', kind: 'race', stage: 'behaviour',
    why: 'problem.yaml says an id is never given twice.', endpoints: ['POST /links'], case: secret, generic: secret, limit: secret, summary: secret, details: { reason: secret, request: secret }, traces: [{ logs: [secret] }],
  }, { id: 'no-visibility', title: 't', status: 'fail', details: { reason: secret } }]
  const out = redactResult(full)
  assert.deepEqual(out.results[0], { id: 'L-S-x', layer: 'L-S', visibility: 'hidden', status: 'fail', verdict: 'Wrong Answer', title: 'the title', summary: 'the title',
    why: 'The problem says an id is never given twice.', endpoints: ['POST /links'] })
  // Why: a passed hidden test has nothing to explain, so it shows no more than its title
  const [passed] = redactResult({ ...full, results: [{ ...full.results[0], status: 'pass' }] }).results
  assert.deepEqual([passed.why, passed.endpoints], [undefined, undefined])
  assert.deepEqual(redactResult(out), out)
  assert.ok(!JSON.stringify(out).includes(secret))
})

// Intent: a visible test carries the reader's own values, which the reader's code controls, so they are bounded
test('a visible test is capped, and the whole result stays under its limit', () => {
  const big = 'x'.repeat(100000)
  const one = {
    id: 'v', title: 't', visibility: 'visible', status: 'fail', stage: 'behaviour', summary: big,
    details: { reason: big, actual: { body: { list: new Array(500).fill(big), deep: [[[[[[[[[[1]]]]]]]]]] } }, error: null },
    traces: new Array(40).fill({ hops: new Array(200).fill({ part: 'a', copy: 1, detail: { secret: 1 } }), logs: new Array(100).fill(big), response: { body: big } }),
  }
  const out = redactResult({ ...result({ verdict: 'Wrong Answer' }), results: [one] })
  assert.ok(out.results[0].summary.length <= 1001)
  assert.ok(!JSON.stringify(out).includes('"secret"'))
  assert.ok(Buffer.byteLength(JSON.stringify(out)) <= MAX_RESULT_BYTES)
  // Why: the API redacts what the runner already redacted, and must get the same
  assert.deepEqual(redactResult(out), out)
  const many = redactResult({ ...result({ verdict: 'Wrong Answer' }), results: new Array(100).fill(one) })
  assert.ok(Buffer.byteLength(JSON.stringify(many)) <= MAX_RESULT_BYTES)
  assert.equal(many.results.length, 100)
})

// Intent: 21 sections 7.4 and 11: bands on Submit. The sentences are the ones engine/explain.js writes
test('the re-test figures become bands, once', () => {
  assert.equal(bandText('db: 2,000 reads a second arrive and it takes 1,600 (125 % busy).'), 'db: 2,000 reads a second arrive and it takes 1,600 (over 100% busy).')
  assert.equal(bandText('(far over 100 % busy) and 8.5 % miss, then 85 %'), '(over 100% busy) and under 70% miss, then 70-100%')
  const slow = 'GET /x: the 99th percentile is 1,240 ms, over the 200 ms target.'
  assert.equal(bandText(slow), 'GET /x: the 99th percentile is over the 200 ms target.')
  assert.equal(bandText(bandText(slow)), bandText(slow))
  const t = { id: 'L-G15a', title: 't', visibility: 'visible', status: 'fail', stage: 'design', summary: '(125 % busy)', details: { reason: '(125 % busy)' } }
  const [out] = redactResult({ ...result(), results: [t] }).results
  assert.deepEqual([out.summary, out.details.reason], ['(over 100% busy)', '(over 100% busy)'])
})

// Intent: only measured figures are banded; the problem's own limit and share stay exact, or a sentence reads as
// "under 70% of requests still fail (the limit is under 70%)". The sentences are the ones tests/kinds/*.js write
test('limits and shares stay exact, failure rates get their own bands', () => {
  const chaos = 'At 20 s db dies, and 10 s later 35 % of requests still fail (the limit is 1 %). db: 900 reads a second arrive and it takes 600 (150 % busy).'
  assert.equal(bandText(chaos), 'At 20 s db dies, and 10 s later 10-50% of requests still fail (the limit is 1 %). db: 900 reads a second arrive and it takes 600 (over 100% busy).')
  assert.equal(bandText(bandText(chaos)), bandText(chaos))
  // Why a two-digit limit too: a match must not start inside the number
  assert.equal(bandText('(the limit is 10 %)'), '(the limit is 10 %)')
  assert.equal(bandText('With one key taking 10 % of the reads, db: (120 % busy).'), 'With one key taking 10 % of the reads, db: (over 100% busy).')
  assert.equal(bandText('db has one instance; without it 100 % of requests fail. Add one.'), 'db has one instance; without it 50-100% of requests fail. Add one.')
  assert.equal(bandText('Without zone a: 0.4 % of requests fail. '), 'Without zone a: under 1% of requests fail. ')
  assert.equal(bandText('Without zone a: 8 % of requests fail. '), 'Without zone a: 1-10% of requests fail. ')
})

// Intent: the runner ran a stranger's code, so Accepted is believed only when every test is there and none failed
test('an Accepted must be whole; anything odd is a judge failure', () => {
  assert.equal(outcomeOf(result(), PROBLEM).passed, true)
  assert.equal(outcomeOf({ ...result(), results: result().results.slice(1) }, PROBLEM), null)
  assert.equal(outcomeOf(result({ patch: { 3: { status: 'fail' } } }), PROBLEM), null)
  assert.equal(outcomeOf(result({ patch: { 0: { id: 'other' } } }), PROBLEM), null)
  assert.equal(outcomeOf({ ...result(), errors: [{ message: 'x' }] }, PROBLEM), null)
  assert.equal(outcomeOf({ ...result(), results: result().results.map((t) => ({ ...t, status: 'skip' })) }, PROBLEM), null)
  for (const raw of [null, 'Accepted', { verdict: 'Great' }, { stage: 'judge_error' }, { stage: 'bad_job' }, result({ verdict: 'Judge Error' })]) {
    assert.equal(outcomeOf(raw, PROBLEM), null, JSON.stringify(raw)?.slice(0, 40))
  }
  const failed = outcomeOf(result({ verdict: 'Wrong Answer', patch: { 0: { status: 'fail' } } }), PROBLEM)
  assert.deepEqual([failed.verdict, failed.passed], ['Wrong Answer', false])
  // a run stopped by a limit has no version of its own
  assert.equal(outcomeOf({ verdict: 'Time Limit Exceeded', results: [], testsVersion: null }, PROBLEM).result.testsVersion, PROBLEM.testsVersion)
})

// Intent: 23 section 8 rule 5: the command fails on any difference
test('calibration reports a wrong verdict, a missing or extra failure and a differing result', () => {
  const r = (verdict, ...ids) => ({ verdict, results: ids.map((id) => ({ id, status: 'fail' })) })
  const want = { verdict: 'Wrong Answer', fails: ['L-G04'] }
  assert.deepEqual(compareDesign('wrong/a', want, r('Wrong Answer', 'L-G04', 'L-G15a'), false), [])
  assert.equal(compareDesign('wrong/a', want, r('Wrong Answer', 'L-G04', 'L-G15a'), true).length, 1)
  assert.equal(compareDesign('wrong/a', want, r('Accepted'), false).length, 2)
  assert.equal(compareDesign('wrong/a', undefined, r('Accepted'), false).length, 1)
  assert.equal(compareDesign('correct/a', undefined, r('Wrong Answer', 'L-G15a'), true).length, 2)
  assert.equal(firstDifference({ a: [{ b: 1 }] }, { a: [{ b: 2 }] }), 'result.a.0.b')
  assert.equal(firstDifference({ a: 1 }, { a: 1, b: 2 }), 'result.b')
  assert.equal(firstDifference({ a: [1] }, { a: [1] }), null)
  assert.equal(witnessProblems({ 'wrong/a': want }, [{ id: 'L-S-1', catches: ['wrong/a'] }], { generic: { catches: { 'L-G13': ['wrong/a'], 'L-G04': ['wrong/a'] } } }).length, 1)
})
