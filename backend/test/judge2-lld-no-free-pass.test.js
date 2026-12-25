// Nothing the reader's code or canvas does may make Accepted easier: a sample request that fails fails the design and
// scale tests, only listed skips are ignored, and canvas values outside the HLD gate's hash buy no capacity.
const test = require('node:test')
const assert = require('node:assert/strict')
const { judgeJob } = require('../judge2/lld/submit/runner/judge')
const { outcomeOf } = require('../judge2/lld/submit/outcome')
const { testResult } = require('../judge2/lld/tests/result')
const { sampleFailure } = require('../judge2/lld/meter/meter')
const { SIZE_KEYS, readCanvas, partSpecs } = require('../judge2/lld/build/canvas')
const { engineDesign } = require('../judge2/lld/engine/design')
const gates = require('../gates/hldPassed')
const { getPythonRuntime, loadLatencyTable } = require('./judge2LldKit')
const { PROBLEM, jobFor } = require('./judge2LldSubmitKit')

const judge = async (job) => judgeJob(job, { runtime: await getPythonRuntime(), latency: loadLatencyTable() })
const scale = (result) => result.results.filter((t) => /^L-G1[45]/.test(t.id))
// Why the long run of x: only the meter pads a URL to the record's size, so this code works in every test and fails
// only on the sample requests
const onSampleOnly = (action) => (files) => {
  const marker = '    if not URL_RE.match(body.url)'
  assert.ok(files['link_server.py'].includes(marker))
  return { ...files, 'link_server.py': files['link_server.py'].replace(marker, `    if "x" * 40 in body.url:\n        ${action}\n${marker}`) }
}

// Intent: code that fails only on the sample workload must not escape the re-test by having it skipped
for (const [how, action, said] of [['crashes', 'raise RuntimeError("meter")', /POST \/links answered 500/], ['refuses', 'fail(429, "later")', /POST \/links with .* answered 429/]]) {
  test(`a design whose create ${how} on the sample requests only is not accepted`, async () => {
    const result = await judge(jobFor('correct/sql-unique-catch', onSampleOnly(action)))
    assert.notEqual(result.verdict, 'Accepted')
    assert.equal(outcomeOf(result, PROBLEM).passed, false)
    const rows = scale(result)
    assert.ok(rows.length > 5)
    // Why the two that need a part the design lacks may stay skipped: that reason is in the drawing
    assert.deepEqual(rows.filter((t) => t.status === 'pass'), [])
    assert.ok(rows.filter((t) => t.status === 'fail').length >= rows.length - 2)
    assert.match(rows.find((t) => t.id === 'L-G14').details.reason, said)
    assert.match(rows.find((t) => t.id === 'L-G15a').details.reason, said)
  })
}

// Intent: the same rule for a request that could not be sent and for a consumer that fails on the sample's messages
test('a skipped sample request and a failed delivery are failures of the sample', () => {
  const steps = [{ send: { method: 'POST', path: '/links' } }, { send: { method: 'GET', path: '/links/$code_0' }, mark: { endpoint: 'GET /links/{code}' } }]
  const ok = { trace: { response: { status_code: 201 } } }
  assert.equal(sampleFailure(steps, [ok, ok]), null)
  assert.match(sampleFailure(steps, [ok, { skipped: true }]).reason, /GET \/links\/\{code\} could not be sent/)
  assert.match(sampleFailure(steps, [{ trace: { response: {} } }, ok]).reason, /POST \/links got no answer/)
  const delivery = { hops: [{ part: 'link_writer' }], response: { outcome: 'error', error: 'KeyError' } }
  assert.match(sampleFailure(steps, [ok, ok], [delivery]).reason, /link_writer failed .*KeyError/)
  assert.match(sampleFailure(steps, [ok, ok], [{ hops: [{ part: 'w' }], error: { message: 'boom' } }]).reason, /boom/)
  assert.equal(sampleFailure(steps, [ok, ok], [{ hops: [{ part: 'w' }], response: { outcome: 'ok' } }]), null)
})

// Intent: only reasons that lie in the problem or the kind of design may leave a test out; anything else is a failure
test('a skip that is not on the list is a failure', () => {
  const row = { id: 'L-G15a', title: 't', layer: 'L-G', visibility: 'visible', kind: 'load', stage: 'design', endpoints: [] }
  for (const reason of ['the sample requests could not run: x', 'some sample requests fail, so their cost cannot be measured', 'anything new']) {
    assert.equal(testResult(row, { skip: reason }).status, 'fail', reason)
    assert.equal(testResult({ ...row, visibility: 'hidden' }, { skip: reason }).status, 'fail', reason)
  }
  for (const reason of ['your design has no cache', 'the design has no queue with a reader', 'skipped for this problem: why', 'checked on Submit', 'GET /x is not written yet']) {
    assert.equal(testResult(row, { skip: reason }).status, 'skip', reason)
  }
})

// Intent: what the canvas may say is what the HLD gate hashed, plus settings that buy nothing
test('canvas values outside the drawing hash buy no capacity', () => {
  assert.deepEqual([...SIZE_KEYS], [...gates.SIZE_KEYS])
  const canvas = {
    parts: [
      { id: 'f', kind: 'function', sizes: { maxConcurrency: 1000000 }, settings: { max_concurrency: 900000, min_warm: 50, source: 'q' } },
      { id: 's', kind: 'event-stream', sizes: { shards: 2, partitions: 500 }, settings: { partitions: 500 } },
      { id: 'w', kind: 'worker', settings: { copies: 1000, batch_size: 10, source: 's' } },
    ],
    arrows: [],
  }
  const read = readCanvas(canvas)
  const specs = partSpecs(read.parts, read.arrows, { config: {}, sql: {} })
  const [f, s, w] = ['f', 's', 'w'].map((id) => specs.find((p) => p.name === id))
  assert.deepEqual([f.max_concurrency, f.min_warm, f.sizes, f.source], [undefined, undefined, {}, 'q'])
  assert.deepEqual([s.partitions, w.copies, w.batch_size, w.source], [2, undefined, undefined, 's'])
  // Why the engine too, given the raw values: it is the second door to the same numbers
  const { parts } = engineDesign([
    { name: 'f', kind: 'function', sizes: { maxConcurrency: 1000000 }, max_concurrency: 900000, arrows: [] },
    { name: 's', kind: 'event-stream', sizes: { partitions: 500 }, arrows: [] },
  ])
  assert.equal(parts.get('f').concurrency, parts.get('f').model.slotsMax)
  assert.equal(parts.get('s').groups, 1)
})

// Item K: a boundary bug was reported as "Doesn't Scale" and an index test (amazon-flex-shifts)
test('a valid request refused with 4xx says which request, as a wrong answer', () => {
  const { sampleFailure } = require('../judge2/lld/meter/meter')
  const { testResult } = require('../judge2/lld/tests/result')
  const { unmeasured } = require('../judge2/lld/tests/retest')
  const steps = [{ send: { method: 'POST', path: '/shifts', body: { places: 500 } } }]
  const failure = sampleFailure(steps, [{ trace: { response: { status_code: 400, body: { error: 'invalid' } } } }])
  const test = { id: 'L-G14', title: 'Queries on big tables use an index', visibility: 'visible', stage: 'design', endpoints: [] }
  const result = testResult(test, unmeasured({ ok: true, failure }))
  assert.strictEqual(result.verdict, 'Wrong Answer')
  assert.strictEqual(result.summary, 'Your code refused a valid request: POST /shifts with {"places":500} answered 400 {"error":"invalid"}')
})
