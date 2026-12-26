// tests: the HLD judge's timeline engine (backend/judge2/hld/engine/timeline.js, summary.js) and the chaos scenarios the checks of H6
// will run on the URL shortener's calibration drawings (H-G13 to H-G16). Why: a Not Fault Tolerant verdict is a comparison of these
// series with the problem's limits (1 % errors, back within 30 s), so a correct design that fails, or a wrong one that passes, is a
// wrong verdict. The faults themselves have their own file (judge2-hld-faults.test.js).
// Model used (engine/timeline.js, all estimates to confirm): health check 5 s x 2 = 10 s, SQL promotion 20 s after that, 2 retries
// 1 s apart for endpoints safe to retry, a queued call gives up after 2 s, a flushed cache refills at hot lookups / hot keys.
const { test } = require('node:test')
const assert = require('node:assert')
const { runSteady, runTimeline, busiestOfRole, errorSeries, maxErrorRate, timeToRecover, peakQueue, maxP99Ms, TIMELINE_DEFAULTS, p99WaitMs } = require('../judge2/hld/engine')
const { FAULTS } = require('../judge2/hld/faults')
const { tinySpec, client, server, part, arrows, design, inputOf, near, realProblem, realDesign } = require('./judge2-hld-kit')

const GET = 'GET /links/{code}'
const POST = 'POST /links'
// the tiny problem's own read endpoint, for the hand-made drawings
const TGET = 'GET /items/{id}'
const run = (input, faults, scenario, options) => runTimeline(input, { ...scenario, faults }, { faults: FAULTS, ...options })
const partOf = (r, id) => r.parts.find((p) => p.id === id)
const epOf = (r, key) => r.endpoints.find((e) => e.key === key)

// ---------- the engine on a hand-made drawing ----------

// the plan's walk-through shape with 6 servers (1,200 a second against 1,000 asked): a queue is easy to make with a burst
function sixServers() {
  return design(
    [client('u', 'user'), client('a', 'admin'), part('lb', 'load-balancer', { nodes: 2 }), server('srv', 6), part('cache', 'cache', { nodes: 1 }), part('db', 'sql-database', { replicas: 1 })],
    arrows(['u', 'lb'], ['a', 'lb'], ['lb', 'srv'], ['srv', 'cache'], ['srv', 'db']),
  )
}

// Intent: 100 ms steps over 60 s is the plan's own shape, and the report says what model produced it
test('the report is 600 steps of 100 ms with every series that long, and echoes the model used', () => {
  const r = run(inputOf(tinySpec(), sixServers()), [])
  assert.deepStrictEqual([r.steps, r.stepMs, r.durationS], [600, 100, 60])
  for (const p of r.parts) for (const series of [p.busy, p.queue, p.dropped, p.aliveUnits, p.routedUnits, ...p.groups.flatMap((g) => [g.demand, g.capacity, g.busy, g.queue, g.dropped])]) assert.strictEqual(series.length, 600)
  for (const e of r.endpoints) for (const series of [e.rate, e.errorRate, e.dropped, e.p99Ms]) assert.strictEqual(series.length, 600)
  assert.deepStrictEqual(r.model.health, { intervalS: 5, unhealthyThreshold: 2 })
  assert.strictEqual(r.model.detectS, 10)
  assert.deepStrictEqual([r.model.failover.promoteS, r.model.retry.max, r.model.queueWaitS], [20, 2, 2])
  assert.deepStrictEqual(TIMELINE_DEFAULTS.retry, { max: 2, delayS: 1 })
  // steps and duration are options
  const short = runTimeline(inputOf(tinySpec(), sixServers()), {}, { durationS: 3, stepMs: 50 })
  assert.deepStrictEqual([short.steps, short.endpoints[0].rate.length], [60, 60])
})

// Intent: with no fault the timeline is the steady engine at every step: same busy %, same p99, no errors. This ties the two engines
// together, so a design that passes the steady tests starts every chaos run from a state the reader has already seen.
test('with no fault every step equals the steady engine: busy %, p99, no errors, no queue, every unit alive', () => {
  const input = inputOf(tinySpec(), sixServers())
  const steady = runSteady(input)
  const r = run(input, [])
  for (const p of steady.parts) {
    const t = partOf(r, p.id)
    assert.ok(t.busy.every((b) => near(b, p.busy, 1e-9)), p.id)
    assert.ok(t.aliveUnits.every((u) => u === p.units) && t.queue.every((q) => q === 0))
  }
  for (const e of steady.endpoints) {
    const t = epOf(r, e.key)
    assert.ok(t.p99Ms.every((v) => near(v, e.p99Ms, 1e-9)) && t.errorRate.every((x) => x === 0), e.key)
  }
  assert.deepStrictEqual(r.events, [])
})

// Intent: the burst is how a backlog is made (H-G17): extra load for a while; the queue grows while demand is over capacity, stops
// where a request would wait 2 s, and drains when the load is back. By hand: 6 servers do 1,200 a second; a 2 x burst asks 2,000
// for 5 s (5.0 to 10.0): the queue grows 800 a second to 1,200 x 2 s = 2,400 (at 8.0 s) and the rest is dropped; after the burst
// 1,000 are asked and 1,200 done, so it drains 200 a second: 2,400 / 200 = 12 s, empty at 22.0 s.
test('a burst grows a queue to 2 s of work, drops what cannot wait, and the queue drains 200 a second after it', () => {
  const r = runTimeline(inputOf(tinySpec(), sixServers()), { burst: { at: 5, forS: 5, multiplier: 2 } }, { retry: { max: 0 } })
  const q = peakQueue(r, { part: 'srv' })
  assert.ok(near(q.value, 2400, 1e-6) && near(q.atS, 8, 0.15))
  const queue = partOf(r, 'srv').queue
  assert.ok(near(queue[100], 2400 - 20, 1e-6) && queue[49] === 0)
  const empty = queue.findIndex((v, i) => i > 100 && v < 1e-6)
  assert.ok(near(empty / 10, 22, 0.15), `empty at ${empty / 10} s`)
  // while it is full, requests are dropped (between 8 and 10 s) and p99 carries the 2 s wait; afterwards both are gone
  const err = epOf(r, TGET).errorRate
  assert.ok(err[85] > 0 && err[110] === 0 && err[40] === 0)
  assert.ok(maxP99Ms(r, TGET).value >= 2000)
  // the balancer is asked 2,000 only during the burst
  const lb = partOf(r, 'lb').groups[0].demand
  assert.deepStrictEqual([lb[49], lb[50], lb[99], lb[100]], [1000, 2000, 2000, 1000])
})

// Intent: a scenario code builds must be checked loudly (a hot key is a steady test, a burst needs positive numbers)
test('bad scenarios and options are refused with a message', () => {
  const input = inputOf(tinySpec(), sixServers())
  assert.throws(() => runTimeline(input, { hotKey: { endpoint: 'GET /items/{id}', share: 0.3 } }), /hot key/)
  assert.throws(() => runTimeline(input, { burst: { at: 1, forS: 0, multiplier: 2 } }), /burst.forS/)
  assert.throws(() => runTimeline(input, { removed: { nope: 1 } }), /not a part/)
  assert.throws(() => runTimeline(input, { faults: 'kill' }), /list/)
  assert.throws(() => runTimeline(input, {}, { stepMs: 0 }), /stepMs/)
  assert.throws(() => runTimeline(input, {}, { health: { intervalS: -1 } }), /intervalS/)
})

// Intent: units removed in the scenario are gone and out of rotation from the start (a design already running with a unit lost)
test('scenario.removed starts the run with those units dead and already out of rotation: no errors, less capacity', () => {
  const r = runTimeline(inputOf(tinySpec(), sixServers()), { removed: { db: 1 } })
  assert.ok(partOf(r, 'db').aliveUnits.every((u) => u === 1) && partOf(r, 'db').routedUnits.every((u) => u === 1))
  // 2 units x 5,000 reads a second, one left
  assert.ok(partOf(r, 'db').groups.find((g) => g.limit === 'reads_per_second').capacity.every((c) => c === 5000))
  assert.ok(r.endpoints.every((e) => e.errorRate.every((x) => x === 0)))
})

// ---------- summary helpers on a made-up report ----------

// Why a made-up report: the helpers read arrays only, so the cases (dips, never recovers, a late fault) can be written by hand
const fake = (errors, extra) => ({
  steps: errors.length,
  stepMs: 100,
  firstFaultS: 0.2,
  endpoints: [
    { key: 'A', rate: errors.map(() => 100), dropped: errors.map((e) => e * 100), errorRate: errors, p99Ms: errors.map((e) => 10 + e * 100) },
    { key: 'B', rate: errors.map(() => 100), dropped: errors.map(() => 0), errorRate: errors.map(() => 0), p99Ms: errors.map(() => 5) },
  ],
  parts: [{ id: 'p', groups: [{ limit: 'l', queue: errors.map((e) => e * 1000) }] }],
  ...extra,
})

// Intent: "recovered" means under the limit and STAYING there: the end of the last breach, counted from the fault
test('timeToRecover: seconds from the fault to the end of the last breach; 0 if never breached; null if still breached at the end', () => {
  //            0     1     2    3    4    5    6     7    8    9
  const dips = [0, 0, 0.5, 0.5, 0, 0.5, 0, 0, 0, 0]
  // last breach is step 5; the first good step is 6 = 0.6 s; the fault was at 0.2 s
  assert.ok(near(timeToRecover(fake(dips), { limit: 0.01 }), 0.4, 1e-9))
  assert.strictEqual(timeToRecover(fake([0, 0, 0, 0, 0, 0]), { limit: 0.01 }), 0)
  assert.strictEqual(timeToRecover(fake([0, 0, 0.5, 0.5, 0.5, 0.5]), { limit: 0.01 }), null)
  // exactly at the limit is not a breach
  assert.strictEqual(timeToRecover(fake([0, 0, 0.01, 0.01, 0.01, 0.01]), { limit: 0.01 }), 0)
  // fromS overrides the clock's start; a breach before it does not count
  assert.strictEqual(timeToRecover(fake(dips), { limit: 0.01, fromS: 0.7 }), 0)
  // per endpoint: B never errs; overall is the share of failed attempts of the whole service
  assert.strictEqual(timeToRecover(fake(dips), { limit: 0.01, endpoint: 'B' }), 0)
  assert.ok(near(errorSeries(fake(dips))[2], 0.25, 1e-9))
  assert.throws(() => timeToRecover(fake(dips), {}), /limit/)
  assert.throws(() => timeToRecover(fake(dips), { limit: 0.1, endpoint: 'Z' }), /no endpoint/)
})

// Intent: the numbers the reader is shown: how bad, when, how long a queue
test('maxErrorRate, peakQueue and maxP99Ms report the worst value and the second it happened', () => {
  const r = fake([0, 0.1, 0.4, 0.2, 0])
  assert.deepStrictEqual(maxErrorRate(r, { endpoint: 'A' }), { value: 0.4, atS: 0.2 })
  assert.deepStrictEqual(maxErrorRate(r), { value: 0.2, atS: 0.2 })
  assert.deepStrictEqual(peakQueue(r), { value: 400, part: 'p', limit: 'l', atS: 0.2 })
  assert.deepStrictEqual(peakQueue(r, { part: 'other' }), { value: 0, part: null, limit: null, atS: 0 })
  assert.ok(near(maxP99Ms(r, 'A').value, 50, 1e-9))
})

// ---------- the URL shortener's calibration drawings ----------

const CORRECT = ['correct/kv-cache-three-zones', 'correct/sql-replicas-two-zones', 'correct/cdn-sql-cache']
// Why built once per file: loading and routing a drawing costs more than a run
const loaded = new Map()
async function load(file) {
  if (!loaded.has(file)) {
    const spec = await realProblem()
    loaded.set(file, { spec, input: inputOf(spec, await realDesign(file)) })
  }
  return loaded.get(file)
}
// the limits the problem sets (problem.yaml `targets`): errors under 1 %, gone within 30 s of the failure
const withinLimits = (spec, r, label) => {
  const { maxErrorRate: limit, recoverWithinS } = spec.targets
  for (const e of r.endpoints) {
    const t = timeToRecover(r, { limit, endpoint: e.key })
    assert.ok(t !== null && t <= recoverWithinS, `${label}: ${e.key} recovers in ${t}`)
    assert.ok(errorSeries(r, e.key)[r.steps - 1] === 0, `${label}: ${e.key} ends clean`)
  }
}

// Intent: H-G14. Every part of a correct design loses one unit at 10 s (the worst one: a SQL primary), and every server group loses
// all its copies: errors are over 1 % only until the health check moves traffic (10 s), or for a SQL create until a replica is
// promoted (30 s, the limit, so the check must accept "exactly the limit"), and every endpoint ends clean.
for (const file of CORRECT) {
  test(`${file}: H-G14, a part dies at 10 s (each part's worst unit, each server group whole, every cache) and errors recover within 30 s`, async () => {
    const { spec, input } = await load(file)
    for (const p of input.design.parts.filter((x) => x.route !== 'source' && x.capKind !== null)) {
      withinLimits(spec, run(input, [{ fault: 'kill', at: 10, params: { part: p.id } }]), `${file} loses one unit of ${p.id}`)
      if (p.route === 'code') withinLimits(spec, run(input, [{ fault: 'kill', at: 10, params: { part: p.id, units: 'all' } }]), `${file} loses ${p.id}`)
    }
    if (input.design.parts.some((p) => p.role === 'cache')) withinLimits(spec, run(input, [{ fault: 'kill', at: 10, params: { role: 'cache', units: 'all' } }]), `${file} loses every cache`)
  })
}

// Intent: the SQL designs' creates are down for 30 s after the primary dies (detection 10 s + promotion 20 s), the key-value design's
// are down for 10 s (one of 4 partitions, and it is noticed): the numbers the owner is asked to confirm
test('H-G14 numbers: a SQL primary lost at 10 s fails creates for exactly 30 s, a key-value partition for 10 s', async () => {
  const sql = await load('correct/sql-replicas-two-zones')
  const kv = await load('correct/kv-cache-three-zones')
  const a = run(sql.input, [{ fault: 'kill', at: 10, params: { part: 'store' } }])
  assert.strictEqual(timeToRecover(a, { limit: 0.01, endpoint: POST }), 30)
  assert.strictEqual(timeToRecover(a, { limit: 0.01, endpoint: GET }), 10)
  assert.deepStrictEqual(a.events.filter((e) => e.type === 'failover').map((e) => e.atS), [40])
  const b = run(kv.input, [{ fault: 'kill', at: 10, params: { part: 'store' } }])
  assert.strictEqual(timeToRecover(b, { limit: 0.01, endpoint: POST }), 10)
  // the overall rate hides a create outage (creates are 1 % of the traffic): a check must look per endpoint
  // the drawing's database has 2 shards, so one dead primary stops half of the creates
  assert.ok(near(maxErrorRate(a, { endpoint: POST }).value, 0.5) && maxErrorRate(a, { endpoint: POST }).value > maxErrorRate(a).value)
})

// Intent: H-G15. The busiest store (by the steady busy %) runs 5 x slower for 60 s: the three correct designs keep errors at zero
// and every p99 within its target (a 5 x slower read is 40 ms, a write 75 ms); a design with no cache and 3 database units does not.
for (const file of CORRECT) {
  test(`${file}: H-G15, the busiest store 5 x slower for 60 s: no errors, no queue, p99 within targets`, async () => {
    const { spec, input } = await load(file)
    const store = busiestOfRole(runSteady(input), 'db')
    const r = run(input, [{ fault: 'slow', at: 10, params: { part: store, factor: 5, forS: 60 } }])
    assert.strictEqual(maxErrorRate(r).value, 0)
    assert.strictEqual(peakQueue(r).value, 0)
    for (const e of spec.endpoints) assert.ok(maxP99Ms(r, e.key).value <= e.p99Ms, `${file} ${e.key} p99 ${maxP99Ms(r, e.key).value}`)
  })
}

test('wrong/sql-no-cache-slow-db: the same slow store (3 units x 5,000 / 5 = 3,000 reads a second for 3,960 opens) never recovers', async () => {
  const { spec, input } = await load('wrong/sql-no-cache-slow-db')
  const calm = run(input, [])
  assert.strictEqual(maxErrorRate(calm).value, 0)
  const r = run(input, [{ fault: 'slow', at: 10, params: { part: busiestOfRole(runSteady(input), 'db'), factor: 5, forS: 60 } }])
  assert.strictEqual(timeToRecover(r, { limit: spec.targets.maxErrorRate, endpoint: GET }), null)
  assert.ok(maxErrorRate(r, { endpoint: GET }).value > 0.2 && peakQueue(r, { part: 'store' }).value > 0)
  // its own correct-looking parts are fine: it loses a server copy and recovers like the others
  withinLimits(spec, run(input, [{ fault: 'kill', at: 10, params: { part: 'api_a' } }]), 'sql-no-cache-slow-db loses a copy')
})

// Intent: H-G16. Every cache empties at 10 s at the peak. The two designs with a cache keep errors at zero (the store has room for the
// misses), and the report shows the refill is slow: the hot set is 1 M keys, 3,564 hot lookups a second, so 50 s bring back only
// 1 - e^(-50 x 3,564 / 1 M) = 16 % of it (kv) and 3.5 % behind a CDN (which sends far fewer lookups). A design with no cache has
// nothing to flush.
for (const file of CORRECT) {
  test(`${file}: H-G16, every cache emptied at 10 s: no errors, no queue`, async () => {
    const { input } = await load(file)
    const r = run(input, [{ fault: 'flush', at: 10, params: {} }])
    assert.strictEqual(maxErrorRate(r).value, 0)
    assert.strictEqual(peakQueue(r).value, 0)
    const cache = r.parts.find((p) => p.role === 'cache')
    if (cache) {
      assert.deepStrictEqual([cache.warmth[99], cache.warmth[100] < 0.001], [1, true])
      assert.ok(cache.warmth[599] > 0.01 && cache.warmth[599] < 0.25, `warmth at the end ${cache.warmth[599]}`)
      // the store sees the misses at once: its busy share rises at 10 s (by a third behind a CDN, which hides most opens; by 10 x without)
      const store = r.parts.find((p) => p.role === 'db')
      assert.ok(store.busy[100] > 1.2 * store.busy[99] && store.busy[100] < 1)
    } else assert.deepStrictEqual(r.events, [])
  })
}

test('wrong/one-cache-node: a flush at the peak sends 3,960 opens to one partition (3,000 a second): errors never come back', async () => {
  const { spec, input } = await load('wrong/one-cache-node')
  assert.strictEqual(maxErrorRate(run(input, [])).value, 0)
  const r = run(input, [{ fault: 'flush', at: 10, params: {} }])
  assert.strictEqual(timeToRecover(r, { limit: spec.targets.maxErrorRate, endpoint: GET }), null)
  assert.ok(maxErrorRate(r, { endpoint: GET }).value > 0.3)
  assert.ok(peakQueue(r, { part: 'store' }).value > 0 && partOf(r, 'store').busy[100] > 1)
  // the same fault on the correct kv design (same shape, 3 nodes and 4 partitions) is harmless
  assert.strictEqual(maxErrorRate(run((await load('correct/kv-cache-three-zones')).input, [{ fault: 'flush', at: 10, params: {} }])).value, 0)
  // and losing its only cache node is as bad as emptying it
  const lost = run(input, [{ fault: 'kill', at: 10, params: { part: 'cache' } }])
  assert.strictEqual(timeToRecover(lost, { limit: spec.targets.maxErrorRate, endpoint: GET }), null)
})

// Intent: H-G13 uses the same engine: one zone lost in turn; the three correct designs recover within 30 s, the one with one cache
// node and one partition (both regional, so one node is "in" every zone) does not
test('H-G13 on the same engine: each zone lost at 10 s: correct designs recover within 30 s, wrong/one-cache-node does not', async () => {
  for (const file of CORRECT) {
    const { spec, input } = await load(file)
    for (const zone of ['zone-a', 'zone-b', 'zone-c'].filter((z) => input.design.parts.some((p) => p.zone === z))) {
      withinLimits(spec, run(input, [{ fault: 'zone_down', at: 10, params: { zone } }]), `${file} loses ${zone}`)
    }
  }
  const { spec, input } = await load('wrong/one-cache-node')
  const r = run(input, [{ fault: 'zone_down', at: 10, params: { zone: 'zone-a' } }])
  assert.strictEqual(timeToRecover(r, { limit: spec.targets.maxErrorRate, endpoint: GET }), null)
})

// Intent: no randomness and no clock: the same input twice gives deep-equal reports, and a report cannot be changed by a caller
test('the same input twice gives deep-equal frozen reports', async () => {
  const { input } = await load('correct/kv-cache-three-zones')
  const faults = [{ fault: 'kill', at: 10, params: { part: 'api_a' } }, { fault: 'flush', at: 20, params: {} }, { fault: 'slow', at: 30, params: { part: 'store', factor: 3, forS: 10 } }]
  const a = run(input, faults)
  const b = run(input, faults)
  assert.deepStrictEqual(a, b)
  assert.ok(Object.isFrozen(a) && Object.isFrozen(a.parts[0].busy) && Object.isFrozen(a.events))
  assert.throws(() => a.parts[0].busy.push(1), TypeError)
})

// Intent: the plan says to build optimal code: the cost step runs again only when a health check changes the routing, never per step.
// A guard that 600 steps run quickly: one run is about 15 to 30 ms on a laptop; 1,000 ms is a generous limit that still catches an
// accidental per-step recompute (which is 100 times slower).
test('600 steps with three faults run in well under a second', async () => {
  const { input } = await load('correct/cdn-sql-cache')
  const faults = [{ fault: 'kill', at: 10, params: { part: 'api_a', units: 'all' } }, { fault: 'flush', at: 20, params: {} }, { fault: 'slow', at: 30, params: { role: 'db', factor: 5, forS: 20 } }]
  const t0 = Date.now()
  const r = run(input, faults)
  const ms = Date.now() - t0
  assert.strictEqual(r.steps, 600)
  assert.ok(ms < 1000, `took ${ms} ms`)
})

// ---------- cost rows that follow the hit ratio (finding 4 of issue 143) ----------

// Intent: a row proportional to cache_hit_ratio (no `complement`) is 0 when the ratio is 0, so a group built only from the
// ratio-0 costs had no place for it and its load was dropped in every timeline (H-G13 to H-G16 ran too light). By hand: the create
// is 100 a second and writes in the store once per hit-ratio of 0.8, so 80 a second; the timeline must put the same load on the
// store as the steady engine, which the groups of the two ratios together make possible.
test('a cost row proportional to the hit ratio with no complement still loads its part in the timeline', () => {
  const d = design(
    [client('u', 'user'), client('a', 'admin'), part('lb', 'load-balancer', { nodes: 2 }), server('srv', 6), part('cache', 'cache', { nodes: 1 }), part('db', 'sql-database', { replicas: 1 })],
    arrows(['u', 'lb'], ['a', 'lb'], ['lb', 'srv'], ['srv', 'cache'], ['srv', 'db']),
  )
  const spec = tinySpec((p, h) => { h.costs['POST /items'] = h.costs['POST /items'].map((r) => (r.op === 'write' ? { ...r, count: { factor: 'cache_hit_ratio' } } : r)) })
  const input = inputOf(spec, d)
  const steady = runSteady(input)
  const r = run(input, [])
  const db = steady.parts.find((p) => p.id === 'db')
  assert.ok(db.busy > 0)
  assert.ok(partOf(r, 'db').busy.every((b) => near(b, db.busy, 1e-9)), `timeline ${partOf(r, 'db').busy[300]} vs steady ${db.busy}`)
})

// Intent: the two engines must judge the same work (21 section 13, row 73): with no fault and a warm cache, every step's demand
// on a sized key-value store equals the steady engine's, and the latency of the sized drawing is the unsized one's
test('item size: the timeline asks the same units of a key-value store as the steady engine', () => {
  const spec = tinySpec((p, h) => {
    h.costs['GET /items/{id}'][2].bytes = 10240
    h.costs['POST /items'][1].bytes = 10240
  })
  const d = design(
    [client('u', 'user'), client('a', 'admin'), part('lb', 'load-balancer', { nodes: 2 }), server('srv', 8), part('cache', 'cache', { nodes: 2 }), part('db', 'key-value-store', { shards: 16 })],
    arrows(['u', 'lb'], ['a', 'lb'], ['lb', 'srv'], ['srv', 'cache'], ['srv', 'db']),
  )
  const input = inputOf(spec, d)
  const steadyGroups = partOf(runSteady(input), 'db').groups
  const timeGroups = partOf(run(input, []), 'db').groups
  assert.deepStrictEqual(steadyGroups.map((g) => g.limit), timeGroups.map((g) => g.limit))
  for (const [i, g] of timeGroups.entries()) assert.ok(g.demand.every((v) => near(v, steadyGroups[i].demand)), g.limit)
  const unsized = run(inputOf(tinySpec(), d), [])
  assert.deepStrictEqual(run(input, []).endpoints.map((e) => e.p99Ms), unsized.endpoints.map((e) => e.p99Ms))
})

// Intent: calls queue, not units: a partition 80 % busy with 10-unit writes serves 100 calls a second, so its wait is that of a 100-a-second
// copy. Why both engines in one test: a wait worked out from units in either would pass a slow design at the speed target.
test('item size: the queue wait is that of the calls, in both engines', () => {
  const spec = tinySpec((p, h) => { h.costs['POST /items'][1].bytes = 10240 })
  // 100 creates a second x 10 units over 1 partition's 1,000 units would be 100 % busy, so 80 % of the peak
  const withShards = (shards) => design(
    [client('u', 'user'), client('a', 'admin'), part('lb', 'load-balancer', { nodes: 2 }), server('srv', 8), part('cache', 'cache', { nodes: 2 }), part('db', 'key-value-store', { shards })],
    arrows(['u', 'lb'], ['a', 'lb'], ['lb', 'srv'], ['srv', 'cache'], ['srv', 'db']),
  )
  const input = inputOf(spec, withShards(1))
  const wait = p99WaitMs(1, 100, 0.8)
  assert.ok(wait > 200, 'the case is a real wait')
  // the same drawing with small items and room to spare: its line is the write's own time with no wait
  const line = (r) => r.endpoints.find((e) => e.key === 'POST /items').path.find((l) => l.part === 'db').ms
  const noWait = runSteady(inputOf(tinySpec(), withShards(16)), { multiplier: 0.8 })
  assert.ok(near(line(runSteady(input, { multiplier: 0.8 })) - line(noWait), wait, 1e-6))
  const steadyP99 = runSteady(input, { multiplier: 0.8 }).endpoints.find((e) => e.key === 'POST /items').p99Ms
  assert.ok(near(run(input, [], { multiplier: 0.8 }).endpoints.find((e) => e.key === 'POST /items').p99Ms[300], steadyP99, 1e-6))
})

// ---------- later work and lost cache memory ----------

// Why one helper: the next three tests need the tiny problem with a worker behind a queue; `laterRows` are what the worker's
// side does after the answer to a create
const laterSpec = (laterRows, mutate) => tinySpec((p, h) => {
  h.costs['POST /items'] = [{ role: 'server', op: 'handle', count: 1 }, { role: 'queue', op: 'send', count: 1 }, { role: 'worker', op: 'handle', count: 1, later: true }, ...laterRows]
  mutate?.(p, h)
})
const queued = (servers, extra = [], wires = []) => design(
  [client('u', 'user'), client('a', 'admin'), part('lb', 'load-balancer', { nodes: 2 }), server('srv', servers), part('db', 'sql-database', { replicas: 2 }), part('q', 'queue'), part('w', 'worker', { copies: 8 }), ...extra],
  arrows(['u', 'lb'], ['a', 'lb'], ['lb', 'srv'], ['srv', 'db'], ['srv', 'q'], ['q', 'w'], ...wires),
)

// Intent: later work on an account-wide limit must only take what requests leave. By hand: the queue's account does 300 messages a
// second; creates send 100 (live) and the worker publishes 5 per message (500 wanted). A split by demand would give the creates
// 300 x 100 / 600 = 50 and drop half of them; live first gives them 100 and the publishes 200.
test('a shared account limit serves requests first and gives later work only the rest', () => {
  const spec = laterSpec([{ role: 'topic', op: 'publish', count: 5, later: true }])
  const r = run(inputOf(spec, queued(8, [part('t', 'pubsub')], [['w', 't']])), [])
  assert.ok(epOf(r, 'POST /items').errorRate.every((x) => x === 0))
  assert.ok(partOf(r, 'q').dropped.every((x) => x === 0))
  const topic = partOf(r, 't').groups[0]
  assert.ok(near(topic.capacity[300], 200) && topic.busy[300] <= 1 + 1e-9, `${topic.capacity[300]} ${topic.busy[300]}`)
})

// Intent: a failed create queued nothing, and its retry must not put a second message behind the first. By hand: 2 servers do 400 a
// second against 1,000 asked, so creates fail; what reaches the worker in a step is the accepted share of the attempts.
test('the later backlog receives only accepted requests', () => {
  const r = run(inputOf(laterSpec([]), queued(2)), [])
  const post = epOf(r, 'POST /items')
  assert.ok(post.errorRate[300] > 0.3)
  const asked = partOf(r, 'w').groups[0].demand
  assert.ok(near(asked[300], post.rate[300] * (1 - post.errorRate[299]), 1e-6), `${asked[300]} of ${post.rate[300]}`)
})

// Intent: a cache that lost a node cannot refill keys it has no room for. By hand: 3 nodes keep 13.5 GB, exactly the hot set, so
// with one dead the ratio is 0.8 x 2/3 and the database reads 900 x (1 - 0.5333) = 420 a second, as in the steady engine.
test('a cache that lost a node refills only up to the memory left', () => {
  const spec = tinySpec((p, h) => { h.hidden.cache_hot_set_gb = { value: 13.5, unit: 'GB', why: 'a test number' } })
  const d = design(
    [client('u', 'user'), client('a', 'admin'), part('lb', 'load-balancer', { nodes: 2 }), server('srv', 8), part('cache', 'cache', { nodes: 3 }), part('db', 'sql-database', { replicas: 1 })],
    arrows(['u', 'lb'], ['a', 'lb'], ['lb', 'srv'], ['srv', 'cache'], ['srv', 'db']),
  )
  const input = inputOf(spec, d)
  const r = run(input, [{ fault: 'kill', at: 5, params: { part: 'cache', units: 1 } }])
  const cache = partOf(r, 'cache')
  assert.ok(near(cache.warmth[599], 2 / 3), `warmth ${cache.warmth[599]}`)
  const steady = partOf(runSteady(input, { removed: { cache: 1 } }), 'db').groups.find((g) => g.limit === 'reads_per_second')
  const timeline = partOf(r, 'db').groups.find((g) => g.limit === 'reads_per_second')
  assert.ok(near(steady.demand, 420) && near(timeline.demand[599], 420), `${steady.demand} ${timeline.demand[599]}`)
})
