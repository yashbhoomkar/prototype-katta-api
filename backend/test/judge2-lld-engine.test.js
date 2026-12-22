// The LLD judge's engine (L-G15, judge2/lld/engine/): demand, capacity, latency, faults and time, on a small design and
// hand-written MeasuredCosts. Why hand-written: each number below can then be worked out from capacity.yaml.
const test = require('node:test')
const assert = require('node:assert')

const { engineDesign } = require('../judge2/lld/engine/design')
const { evaluate, busiestPool } = require('../judge2/lld/engine/steady')
const { simulate } = require('../judge2/lld/engine/timeline')
const { scenario } = require('../judge2/lld/engine/state')
const { FAULTS } = require('../judge2/lld/faults')

// Why one server in front of one database: the smallest design with a queue at two parts and a replica to lose
const SPECS = [
  { name: 'api', kind: 'server', sizes: { copies: 4 }, settings: {}, arrows: ['db'] },
  { name: 'db', kind: 'sql-database', sizes: { replicas: 1 }, settings: {}, arrows: [] },
]
const row = (part, operation, count, bytes = 500) => ({ part, operation, count, bytes })
// Why: one open makes `reads` reads, so the database's share is easy to work out
const costsWith = (reads) => ({
  endpoints: [{ endpoint: 'GET /x', share: 1, calls: [row('api', 'GET', 1), row('db', 'SELECT', reads)], after: [], cache: null }],
  background: [], caches: [], consumers: [], queries: [],
})
const GOALS = { peakRps: 2000, records: 1000, skew: { top: 0.01, takes: 0.9 }, reads: new Set(['GET /x']), maxErrorRate: 0.01 }
const pool = (result, part, name) => result.pools.find((p) => p.part === part && p.pool === name)

test('busy share is demand over capacity, at the copies and units of the drawing', () => {
  const result = evaluate(engineDesign(SPECS), costsWith(3), GOALS)
  // Why: 2000 requests a second over 4 copies of 1000; 6000 reads over 2 instances of 8000
  assert.strictEqual(pool(result, 'api', 'all').busy, 0.5)
  assert.strictEqual(pool(result, 'db', 'read').busy, 0.375)
  assert.strictEqual(result.errorRate, 0)
})

test('past 100 % the share above the limit fails, and waiting raises the 99th percentile', () => {
  const design = engineDesign(SPECS)
  const calm = evaluate(design, costsWith(3), GOALS)
  const over = evaluate(design, costsWith(12), GOALS)
  // Why: 24000 reads against 16000 serve two requests in three per read
  assert.strictEqual(busiestPool(over.pools).part, 'db')
  assert.ok(over.errorRate > 0.9, `${over.errorRate}`)
  assert.ok(over.endpoints[0].p99 > calm.endpoints[0].p99)
})

test('a lost replica halves the reads; a zone takes the units in it; a slow part takes less', () => {
  const design = engineDesign(SPECS)
  const after = (fault, params) => {
    const engine = scenario(design)
    FAULTS[fault].applyToEngine(engine, params, 0)
    return evaluate(design, costsWith(3), GOALS, { events: engine.events, t: 3600, replace: false })
  }
  assert.strictEqual(pool(after('kill', { part: 'db', units: 1 }), 'db', 'read').capacity, 8000)
  assert.strictEqual(pool(after('slow', { part: 'db', factor: 5 }), 'db', 'read').capacity, 3200)
  assert.ok(pool(after('zone_down', { zone: 'a' }), 'api', 'all').capacity < 4000)
})

test('the timeline: errors while a dead copy still gets traffic, none once the health check removes it', () => {
  const design = engineDesign([...SPECS, { name: 'lb', kind: 'load-balancer', sizes: { nodes: 2 }, settings: {}, arrows: ['api'] }])
  const engine = scenario(design)
  FAULTS.kill.applyToEngine(engine, { part: 'api', units: 1 }, 10)
  const { steps } = simulate(design, costsWith(1), GOALS, { events: engine.events })
  const at = (t) => steps.find((s) => s.t >= t).errorRate
  assert.strictEqual(at(5), 0)
  assert.ok(at(11) > 0.2, `${at(11)}`)
  // Why 59 s: past the 20 s the default health check takes (interval 10 s, 2 failed checks)
  assert.strictEqual(at(59), 0)
})

// Why: 21 section 13, same input same output
test('the engine gives the same answer twice', () => {
  const design = engineDesign(SPECS)
  const strip = (r) => JSON.parse(JSON.stringify({ pools: r.pools, endpoints: r.endpoints, errorRate: r.errorRate }))
  assert.deepStrictEqual(strip(evaluate(design, costsWith(12), GOALS)), strip(evaluate(design, costsWith(12), GOALS)))
  assert.deepStrictEqual(simulate(design, costsWith(12), GOALS), simulate(design, costsWith(12), GOALS))
})
