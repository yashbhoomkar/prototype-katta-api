// tests: the four checks of the HLD judge (backend/judge2/hld/checks): under_busy, within_target, recovers_within, drains_within.
// Why: a check is the last word on whether an engine report is acceptable, and the edge ("equal to the limit passes", 21 section 13
// row 39) is exactly where a wrong comparison flips a verdict. Reports here are small hand-made objects with the same fields the
// engine writes, so every number is chosen by the test; a few use the real engine to prove the check reads its real output.
const { test } = require('node:test')
const assert = require('node:assert')
const { CHECKS } = require('../judge2/hld/checks')
const { runSteady, runTimeline } = require('../judge2/hld/engine')
const { FAULTS } = require('../judge2/hld/faults')
const { tinySpec, client, server, part, arrows, design, inputOf } = require('./judge2-hld-kit')

// Why a helper: a timeline report with one endpoint and one part, the error series chosen by the test (100 ms steps)
const timeline = (errors, extra = {}) => ({
  stepMs: 100,
  steps: errors.length,
  firstFaultS: 1,
  endpoints: [{ key: 'GET /x', errorRate: errors, rate: errors.map(() => 100), dropped: errors.map((e) => e * 100), p99Ms: errors.map(() => 10), targetMs: 100 }],
  parts: [],
  ...extra,
})

// ---------- the registry ----------

// Intent: the four checks are filed by their own id, frozen, each with a check function
test('the registry holds the four checks, each filed under its own id', () => {
  assert.deepStrictEqual(Object.keys(CHECKS).sort(), ['drains_within', 'recovers_within', 'under_busy', 'within_target'])
  for (const [k, c] of Object.entries(CHECKS)) assert.ok(c.id === k && typeof c.check === 'function' && Object.isFrozen(c), k)
})

// ---------- under_busy ----------

// Intent: "equal to the limit passes": a part exactly 100 % busy is full, not overloaded; one hair above is over. The worst part is named first.
test('under_busy: exactly 100 % passes, above fails, and the worst part is named first', () => {
  const rep = (a, b) => ({ parts: [{ id: 'a', limit: 'ops', busy: a }, { id: 'b', limit: 'reads', busy: b }] })
  assert.strictEqual(CHECKS.under_busy.check(rep(1, 0.5)).pass, true)
  const r = CHECKS.under_busy.check(rep(1.2, 2.5))
  assert.strictEqual(r.pass, false)
  assert.deepStrictEqual(r.parts.map((p) => p.part), ['b', 'a'])
  assert.strictEqual(r.safe, 'Busiest part: b, over 100 %')
  assert.match(r.reason, /b is 250 % busy/)
})

// Intent: a lower limit is the test's own number, so the safe sentence must not print it
test('under_busy: with a limit other than 100 % the safe sentence prints no number', () => {
  const r = CHECKS.under_busy.check({ parts: [{ id: 'a', limit: 'ops', busy: 0.9 }] }, { max_busy: 0.8 })
  assert.strictEqual(r.pass, false)
  assert.strictEqual(r.safe, 'Busiest part: a, over its limit')
  assert.doesNotMatch(r.safe, /\d/)
})

// Intent: the check reads the real steady report, not just my hand-made one
test('under_busy: reads a real steady report (6 servers are over 100 % at the tiny problem peak)', () => {
  const d = design([client('u', 'user'), client('a', 'admin'), part('lb', 'load-balancer', { nodes: 2 }), server('s', 4), part('db', 'sql-database')], arrows(['u', 'lb'], ['a', 'lb'], ['lb', 's'], ['s', 'db']))
  const r = CHECKS.under_busy.check(runSteady(inputOf(tinySpec(), d), { multiplier: 1 }))
  assert.strictEqual(r.pass, false)
  assert.strictEqual(r.parts[0].part, 's')
})

// ---------- within_target ----------

// Intent: an endpoint that is not served, drops requests, or is too slow each fails for its own reason, in that order of severity
test('within_target: not served, dropping, and too slow are three different failures', () => {
  const ep = (o) => ({ key: 'GET /x', served: true, errorRate: 0, p99Ms: 50, targetMs: 100, withinTarget: true, ...o })
  const run = (e, params) => CHECKS.within_target.check({ endpoints: [ep(e)] }, params)
  assert.strictEqual(run({}).pass, true)
  assert.strictEqual(run({ served: false }).endpoints[0].why, 'not_served')
  assert.strictEqual(run({ errorRate: 0.02 }).endpoints[0].why, 'errors')
  assert.strictEqual(run({ p99Ms: 150, withinTarget: false }).endpoints[0].why, 'slow')
})

// Intent: "equal passes" for the error limit; a looser limit lets small errors through; p99 can be switched off
test('within_target: errors equal to the limit pass, and the p99 part can be turned off', () => {
  const e = { key: 'GET /x', served: true, errorRate: 0.01, p99Ms: 150, targetMs: 100, withinTarget: false }
  assert.strictEqual(CHECKS.within_target.check({ endpoints: [e] }, { max_error_rate: 0.01, p99: false }).pass, true)
  assert.strictEqual(CHECKS.within_target.check({ endpoints: [e] }, { max_error_rate: 0.01 }).pass, false)
  assert.strictEqual(CHECKS.within_target.check({ endpoints: [e] }, { max_error_rate: 0.005, p99: false }).pass, false)
})

// Intent: the safe sentence names the endpoint and the kind of failure and no number
test('within_target: the safe sentence has no number', () => {
  const r = CHECKS.within_target.check({ endpoints: [{ key: 'GET /x', served: true, errorRate: 0, p99Ms: 150, targetMs: 100, withinTarget: false }] })
  assert.strictEqual(r.safe, 'GET /x is too slow')
  assert.match(r.reason, /150 ms.*100 ms/)
})

// ---------- recovers_within ----------

// Intent: errors above the limit from 1.0 s to 2.9 s recover 2.0 s after the fault (it is under the limit from step 30 on); "equal passes" at exactly 2.0 s
test('recovers_within: recovery at exactly the limit passes, a hair later fails', () => {
  const errors = Array.from({ length: 100 }, (_, i) => (i >= 10 && i < 30 ? 0.5 : 0))
  const rep = timeline(errors)
  assert.strictEqual(CHECKS.recovers_within.check(rep, { max_error_rate: 0.01, within_s: 2 }).pass, true)
  const r = CHECKS.recovers_within.check(rep, { max_error_rate: 0.01, within_s: 1.9 })
  assert.strictEqual(r.pass, false)
  assert.strictEqual(r.endpoints[0].recoveredAfterS, 2)
  assert.strictEqual(r.safe, 'GET /x: errors did not recover in time')
})

// Intent: errors at the limit are not a breach (the limit itself is allowed), and errors that never go away are "never recovered"
test('recovers_within: errors equal to the limit are fine, and errors still high at the end never recovered', () => {
  assert.strictEqual(CHECKS.recovers_within.check(timeline(Array(50).fill(0.01)), { max_error_rate: 0.01, within_s: 0 }).pass, true)
  const r = CHECKS.recovers_within.check(timeline(Array.from({ length: 50 }, (_, i) => (i >= 10 ? 0.2 : 0))), { max_error_rate: 0.01, within_s: 30 })
  assert.strictEqual(r.pass, false)
  assert.strictEqual(r.endpoints[0].recoveredAfterS, null)
  assert.match(r.reason, /never got back under/)
})

// Intent: row 39: measured PER ENDPOINT, so a bad endpoint is not hidden by a good one
test('recovers_within: each endpoint is held to the limit on its own', () => {
  const bad = Array.from({ length: 100 }, (_, i) => (i >= 10 && i < 80 ? 1 : 0))
  const rep = timeline(Array(100).fill(0))
  rep.endpoints.push({ key: 'POST /y', errorRate: bad, rate: Array(100).fill(1), dropped: bad, p99Ms: Array(100).fill(10), targetMs: 100 })
  const r = CHECKS.recovers_within.check(rep, { max_error_rate: 0.01, within_s: 5 })
  assert.strictEqual(r.pass, false)
  assert.deepStrictEqual(r.endpoints.map((e) => e.endpoint), ['POST /y'])
})

// Intent: with no fault in the run the clock starts at 0, and the real engine's SQL failover gives exactly the 30 s the plan talks about
test('recovers_within: a lost SQL primary fails creates for exactly 30 s, and 30 s passes', () => {
  const d = design([client('u', 'user'), client('a', 'admin'), part('lb', 'load-balancer', { nodes: 2 }), server('s', 8), part('cache', 'cache', { nodes: 2 }), part('db', 'sql-database', { replicas: 2 })], arrows(['u', 'lb'], ['a', 'lb'], ['lb', 's'], ['s', 'cache'], ['s', 'db']))
  const rep = runTimeline(inputOf(tinySpec(), d), { faults: [{ fault: 'kill', at: 10, params: { part: 'db' } }] }, { faults: FAULTS })
  assert.strictEqual(CHECKS.recovers_within.check(rep, { max_error_rate: 0.01, within_s: 30 }).pass, true)
  const r = CHECKS.recovers_within.check(rep, { max_error_rate: 0.01, within_s: 29.9 })
  assert.strictEqual(r.pass, false)
  assert.strictEqual(r.endpoints[0].endpoint, 'POST /items')
})

// ---------- drains_within ----------

// Intent: a queue that is full from 1.0 s to 2.9 s and empty from 3.0 s drains 1.0 s after a burst that ended at 2.0 s; exactly the
// limit (1 s) passes and a hair less fails
test('drains_within: a queue that empties exactly at the limit passes', () => {
  const queue = Array.from({ length: 100 }, (_, i) => (i >= 10 && i < 30 ? 50 : 0))
  const rep = { stepMs: 100, parts: [{ id: 'q', role: 'queue', queue }, { id: 'srv', role: 'server', queue: Array(100).fill(500) }] }
  assert.strictEqual(CHECKS.drains_within.check(rep, { within_s: 1, from_s: 2 }).pass, true)
  const r = CHECKS.drains_within.check(rep, { within_s: 0.9, from_s: 2 })
  assert.strictEqual(r.pass, false)
  assert.strictEqual(r.parts[0].part, 'q')
  // a server's own queue is not a backlog of work, so it is not looked at
  assert.strictEqual(r.parts.length, 1)
})

// Intent: a worker is a queue too (it holds the messages it has not got to), and a queue that never empties never drained
test('drains_within: a worker backlog counts, and a queue still full at the end never drained', () => {
  const rep = { stepMs: 100, parts: [{ id: 'w', role: 'worker', queue: Array.from({ length: 100 }, (_, i) => (i >= 10 ? 5 : 0)) }] }
  const r = CHECKS.drains_within.check(rep, { within_s: 60, from_s: 1 })
  assert.strictEqual(r.pass, false)
  assert.strictEqual(r.parts[0].drainedAfterS, null)
  assert.strictEqual(r.safe, 'Backlog: w did not drain in time')
})

// Intent: a report with no queue-like part passes and says it checked nothing (the caller decides whether that matters)
test('drains_within: a report with no queue-like part passes with nothing checked', () => {
  const r = CHECKS.drains_within.check({ stepMs: 100, parts: [{ id: 's', role: 'server', queue: [0] }] }, { within_s: 1, from_s: 0 })
  assert.deepStrictEqual([r.pass, r.checked], [true, 0])
})

// Intent: a part with nothing left is not "100000 % busy" (the engine's cap): the reader is told nothing is left to do its work
test('under_busy says a lost part has nothing left to do its work, with no percentage', () => {
  const { runSteady } = require('../judge2/hld/engine')
  const { CHECKS } = require('../judge2/hld/checks')
  const { inputOf, tinySpec } = require('./judge2-hld-kit')
  const d = design([client('u', 'user'), client('a', 'admin'), part('lb', 'load-balancer', { nodes: 2 }), server('s', 8), part('db', 'sql-database')], arrows(['u', 'lb'], ['a', 'lb'], ['lb', 's'], ['s', 'db']))
  const got = CHECKS.under_busy.check(runSteady(inputOf(tinySpec(), d), { removed: { db: 1 } }))
  // Why the servers too: every request waits out its timeout on the dead database and holds its place while it does
  assert.strictEqual(got.reason, 'Nothing is left to do the work of db; s is 1876 % busy (requests in progress); the limit is 100 %.')
  assert.strictEqual(got.safe, 'Nothing is left to do the work of db')
})
