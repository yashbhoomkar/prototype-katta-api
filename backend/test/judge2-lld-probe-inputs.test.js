// What the made-up requests and faults of the LLD judge do at their edges: a right design must never fail, and the
// judge must never crash, because of how a probe was made.
const test = require('node:test')
const assert = require('node:assert/strict')
const { idRuns, lagOf, saysOnce, sizesOf } = require('../judge2/lld/tests/kinds/probes')
const faultSweep = require('../judge2/lld/tests/kinds/fault_sweep')
const { pythonSteps } = require('../judge2/lld/tests/steps')
const { runWorld, docsPart } = require('./judge2LldKit')

const problemWith = (fields) => ({
  rules: ['Nobody can guess a code.'],
  endpoints: [{ method: 'POST', path: '/links', request: { body: { fields } }, response: { body: { fields: { code: {} } } }, errors: [] }],
})
const post = (body) => [[{ type: 'send', endpoint: 'POST /links', method: 'POST', path: '/links', body }]]

// Why: a service may give one long URL one code, so six equal requests would fail a right design
test('codes are asked for with six different bodies, also when no field is named like a key', () => {
  const runs = idRuns(problemWith({ long_url: {} }), post({ long_url: 'https://example.com/a' }))
  assert.equal(runs.length, 1)
  assert.equal(new Set(runs[0].steps.map((s) => JSON.stringify(s.body))).size, 6)
})

// Why: with nothing to vary, equal codes prove nothing
test('no guessing test when the requests cannot be made different', () => {
  assert.deepEqual(idRuns(problemWith({ days: {} }), post({ days: 3 })), [])
  assert.deepEqual(idRuns(problemWith({ kind: { enum: ['a', 'b'] } }), post({ kind: 'a' })), [])
})

// Why: a handler that swallows the store's error may return nothing at all; that is a failed test, not a judge crash
test('a read that gives no answer after a fault fails the test instead of the judge', () => {
  const steps = [{ type: 'send', endpoint: 'GET /x', method: 'GET', path: '/x' }]
  const hops = [{ part: 'db', operation: 'find' }]
  const runtime = {
    runTest: ({ steps: sent }) => ({ ok: true, steps: sent.map((s) => (s.type === 'fault' || !JSON.stringify(s).includes('/x') ? {} : {
      request: { method: 'GET', path: '/x' },
      trace: sent.length === 1 ? { response: { status_code: 200, body: {} }, hops } : { response: null, error: { message: 'boom' }, hops },
    })) }),
  }
  const ctx = { runtime, setup: { parts: [{ name: 'db', kind: 'sql-database' }] } }
  const out = faultSweep.run(ctx, { runs: [{ steps, python: pythonSteps(steps), once: 0, wait: 1000, safe: [], max: 4 }] })
  assert.match(out.failure.reason, /the read gave no answer/)
  assert.equal(out.failure.error.message, 'boom')
})

// Why: an empty $each with $slice is the usual way to only trim a list, and MongoDB saves and counts it
test('$push of nothing with $slice trims the list and counts as a change', async () => {
  const { trace } = await runWorld({
    code: `from katta import docs
c = docs("feeds")
def handle():
    c.insert_one({"_id": 1, "l": [1, 2, 3]})
    a = c.update_one({"_id": 1}, {"$push": {"l": {"$each": [], "$slice": -2}}}).modified_count
    b = c.update_one({"_id": 1}, {"$push": {"l": {"$each": [], "$slice": -2}}}).modified_count
    return [a, b, c.find_one({"_id": 1})["l"]]
`, parts: [docsPart('d', 'collections:\n  feeds:\n    indexes: []\n')],
  })
  assert.equal(trace.error, null, JSON.stringify(trace.error))
  assert.deepEqual(trace.response, [1, 0, [2, 3]])
})

// Why: descriptions were shortened by moving rules to their endpoint; the probes then read too early and wrong designs
// passed the two-writes-at-once test
test('delays, limits and "once" are read from the rules of the endpoints too', () => {
  const said = (rule) => ({ rules: ['Newest first.'], endpoints: [{ rules: [rule] }, {}] })
  assert.equal(lagOf(said('A post shows in the feed within 30 seconds.')), 31_000)
  assert.deepEqual(sizesOf(said('A feed keeps only the newest 20 posts.')), [20])
  assert.deepEqual(sizesOf(said('The 5th wrong try locks the account.')), [5])
  assert.deepEqual(sizesOf(said('A code is 6 digits.')), [])
  assert.equal(saysOnce(said('A group is called once.')), true)
  assert.equal(saysOnce(said('Once a link has expired, its alias is free.')), false)
  assert.equal(saysOnce(said('The change shows at once.')), false)
})
