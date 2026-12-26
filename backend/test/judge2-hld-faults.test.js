// tests: the five faults of the HLD judge (backend/judge2/hld/faults) running inside the timeline engine, on small hand-made
// drawings whose numbers are worked out by hand (the tiny problem: 1,000 requests a second, 900 reads and 100 writes, hit ratio 0.8).
// Why: a fault decides what breaks and when, so a wrong share, a wrong delay or a wrong target moves a Not Fault Tolerant verdict.
// Defaults of the model used below (engine/timeline.js): health check 5 s x 2 = 10 s, SQL promotion 20 s after that, 2 retries 1 s
// apart for endpoints that are safe to retry, a call gives up after 2 s in a queue. Steps are 100 ms: step i is at i / 10 seconds.
const { test } = require('node:test')
const assert = require('node:assert')
const { runTimeline, timeToRecover, peakQueue, p99WaitMs } = require('../judge2/hld/engine')
const { FAULTS } = require('../judge2/hld/faults')
const { tinySpec, client, server, part, arrows, design, inputOf, near, BOTH, realProblem, realDesign } = require('./judge2-hld-kit')

const GET = 'GET /items/{id}'
const POST = 'POST /items'

// Why a helper: every test runs the same way, with the registry of faults passed in (the engine never imports a fault)
const run = (input, faults, scenario, options) => runTimeline(input, { ...scenario, faults }, { faults: FAULTS, ...options })
const partOf = (r, id) => r.parts.find((p) => p.id === id)
const groupOf = (r, id, limit) => partOf(r, id).groups.find((g) => g.limit === limit)
const epOf = (r, key) => r.endpoints.find((e) => e.key === key)
const eventsOf = (r, type) => r.events.filter((e) => e.type === type)
// Why no retries in the exact tests: retries add load on top of the numbers worked out by hand; they have a test of their own
const NO_RETRY = { retry: { max: 0 } }

// Why this drawing: two server groups in two zones (8 copies = 1,600 a second each), regional balancer, cache and database, so
// every part can lose something and the rest still carries 1,000 a second. A balancer splits by units: 500 a second to each group.
function roomy() {
  return design(
    [client('u', 'user'), client('a', 'admin'), part('lb', 'load-balancer', { nodes: 2 }), server('srvA', 8, BOTH, 'zone-a'), server('srvB', 8, BOTH, 'zone-b'), part('cache', 'cache', { nodes: 2 }), part('db', 'sql-database', { replicas: 2 })],
    arrows(['u', 'lb'], ['a', 'lb'], ['lb', 'srvA'], ['lb', 'srvB'], ['srvA', 'cache'], ['srvA', 'db'], ['srvB', 'cache'], ['srvB', 'db']),
  )
}
const roomyInput = () => inputOf(tinySpec(), roomy())

// ---------- the registry ----------

// Intent: the engine finds a fault by its id, so the id inside each file must be the key it is filed under
test('the registry holds the five faults, each filed under its own id, each with an apply function', () => {
  assert.deepStrictEqual(Object.keys(FAULTS).sort(), ['flush', 'kill', 'partition', 'slow', 'zone_down'])
  for (const [key, f] of Object.entries(FAULTS)) assert.ok(f.id === key && typeof f.apply === 'function', key)
  assert.ok(Object.isFrozen(FAULTS))
})

// Intent: a scenario that names a fault nobody registered must stop loudly (a typo would otherwise run a calm scenario and pass)
test('an unknown fault, or a missing registry, is a loud error', () => {
  const input = roomyInput()
  assert.throws(() => runTimeline(input, { faults: [{ fault: 'meteor', at: 1 }] }, { faults: FAULTS }), /does not have/)
  assert.throws(() => runTimeline(input, { faults: [{ fault: 'kill', at: 1, params: { part: 'srvA' } }] }), /does not have/)
  assert.throws(() => run(input, [{ fault: 'kill', at: -1, params: { part: 'srvA' } }]), /from 0/)
})

// ---------- kill ----------

// Intent: a copy that dies keeps getting its share until the health check fires, then its share moves to the others.
// By hand: srvA takes 500 a second = half of each endpoint's requests, and 1 of its 8 copies is dead, so 1/8 of that half fails:
// 0.5 x 0.125 = 6.25 % for 10 s (5.0 to 14.9). After detection srvA has 7 copies in rotation and srvB 8, so the split is 7:8.
test('kill one server copy: 6.25 % of requests fail until the health check at +10 s, then traffic moves 7:8 and nothing fails', () => {
  const r = run(roomyInput(), [{ fault: 'kill', at: 5, params: { part: 'srvA' } }], {}, NO_RETRY)
  const err = epOf(r, GET).errorRate
  assert.strictEqual(err[49], 0)
  for (const i of [50, 100, 149]) assert.ok(near(err[i], 0.0625, 1e-9), `step ${i}`)
  assert.strictEqual(err[150], 0)
  assert.ok(near(epOf(r, POST).errorRate[100], 0.0625, 1e-9))
  assert.deepStrictEqual([partOf(r, 'srvA').aliveUnits[49], partOf(r, 'srvA').aliveUnits[50], partOf(r, 'srvA').routedUnits[149], partOf(r, 'srvA').routedUnits[150]], [8, 7, 8, 7])
  const handle = (id, i) => groupOf(r, id, 'requests_per_second').demand[i]
  assert.ok(near(handle('srvA', 149), 500, 1e-6) && near(handle('srvB', 149), 500, 1e-6))
  assert.ok(near(handle('srvA', 150), (1000 * 7) / 15, 1e-6) && near(handle('srvB', 150), (1000 * 8) / 15, 1e-6))
  assert.deepStrictEqual(r.events.map((e) => [e.atS, e.type, e.part]), [[5, 'units_lost', 'srvA'], [15, 'units_removed', 'srvA']])
  assert.strictEqual(timeToRecover(r, { limit: 0.01 }), 10)
})

// Intent: the health check is a model option, not a constant buried in the engine: a faster check ends the outage sooner
test('options.health sets the detection delay: a 1 s x 2 check removes a dead copy after 2 s instead of 10 s', () => {
  const r = run(roomyInput(), [{ fault: 'kill', at: 5, params: { part: 'srvA' } }], {}, { ...NO_RETRY, health: { intervalS: 1, unhealthyThreshold: 2 } })
  const err = epOf(r, GET).errorRate
  assert.ok(near(err[69], 0.0625, 1e-9) && err[70] === 0)
  assert.strictEqual(r.model.detectS, 2)
})

// Intent: killing a whole part (units "all") loses its whole share until the check, then the sibling part takes everything
test('kill a whole server group: half the requests fail for 10 s, then the other group carries all 1,000 a second', () => {
  const r = run(roomyInput(), [{ fault: 'kill', at: 5, params: { part: 'srvA', units: 'all' } }], {}, NO_RETRY)
  assert.ok(near(epOf(r, GET).errorRate[100], 0.5, 1e-9) && epOf(r, GET).errorRate[150] === 0)
  assert.strictEqual(partOf(r, 'srvA').routedUnits[150], 0)
  assert.ok(near(groupOf(r, 'srvB', 'requests_per_second').demand[150], 1000, 1e-3))
  assert.ok(groupOf(r, 'srvA', 'requests_per_second').demand[150] < 1e-6)
  assert.strictEqual(timeToRecover(r, { limit: 0.01 }), 10)
})

// Intent: the retry policy is part of the model: a safe endpoint is retried 1 s later, up to 2 retries, and the retries are load;
// a create is never retried. By hand at 6.0 s: 900 new + 900 x 6.25 % retried = 956.25; at 7.0 s the retry's own failures add
// 56.25 x 6.25 % = 3.515625: 959.765625. The error rate stays per attempt (6.25 %): retries add load, they do not hide errors.
test('retries: a read is retried 1 s later (up to twice) and the retries load every part; a create is not retried', () => {
  const r = run(roomyInput(), [{ fault: 'kill', at: 5, params: { part: 'srvA' } }])
  const rate = epOf(r, GET).rate
  assert.deepStrictEqual([rate[59], rate[60], rate[70]].map((x) => Math.round(x * 1e6) / 1e6), [900, 956.25, 959.765625])
  assert.ok(epOf(r, POST).rate.every((x) => x === 100))
  assert.deepStrictEqual([epOf(r, GET).retries, epOf(r, POST).retries], [2, 0])
  assert.ok(near(epOf(r, GET).errorRate[60], 0.0625, 1e-9))
  // the load balancer sees the attempts, not just the new requests
  assert.ok(near(groupOf(r, 'lb', 'requests_per_second').demand[60], 956.25 + 100, 1e-6))
})

// Intent: the primary is the unit writes need. Killed at 5 s it is noticed at 15 s and a replica is promoted 20 s later (35 s);
// writes fail for those 30 s, reads lose only the dead unit's share. By hand: 1 of 3 units dead, and a read reaches the database
// on a miss (0.2 of reads), so a read fails with 0.2 / 3 = 6.67 % until the check.
test('kill the primary of a database: writes fail for 30 s until a replica is promoted; reads lose a third of their database calls for 10 s', () => {
  const r = run(roomyInput(), [{ fault: 'kill', at: 5, params: { part: 'db' } }], {}, NO_RETRY)
  const post = epOf(r, POST).errorRate
  assert.deepStrictEqual([post[49], post[50], post[349], post[350]], [0, 1, 1, 0])
  const writes = groupOf(r, 'db', 'writes_per_second').capacity
  assert.deepStrictEqual([writes[49], writes[50], writes[350]], [1000, 0, 1000])
  assert.ok(near(epOf(r, GET).errorRate[100], 0.2 / 3, 1e-9) && epOf(r, GET).errorRate[150] === 0)
  assert.deepStrictEqual(eventsOf(r, 'failover').map((e) => e.atS), [35])
  assert.strictEqual(timeToRecover(r, { limit: 0.01, endpoint: POST }), 30)
  assert.strictEqual(timeToRecover(r, { limit: 0.01, endpoint: GET }), 10)
})

// Intent: which unit dies matters for a store with a primary: a replica lost never stops writes and needs no failover
test('kill a replica of a database (which: "replica"): writes are never interrupted and nothing is promoted', () => {
  const r = run(roomyInput(), [{ fault: 'kill', at: 5, params: { part: 'db', which: 'replica' } }], {}, NO_RETRY)
  assert.ok(epOf(r, POST).errorRate.every((x) => x === 0))
  assert.deepStrictEqual(eventsOf(r, 'failover'), [])
  // the dead replica still fails a third of the database calls of reads until it is removed
  assert.ok(near(epOf(r, GET).errorRate[100], 0.2 / 3, 1e-9))
})

// Intent: a primary with no replica left cannot be replaced, so the outage never ends (no promotion without a live replica)
test('kill the only unit of a database with no replica: writes and reads fail to the end of the run', () => {
  const d = design(
    [client('u', 'user'), client('a', 'admin'), part('lb', 'load-balancer', { nodes: 2 }), server('srv', 10), part('cache', 'cache', { nodes: 1 }), part('db', 'sql-database', {})],
    arrows(['u', 'lb'], ['a', 'lb'], ['lb', 'srv'], ['srv', 'cache'], ['srv', 'db']),
  )
  const r = run(inputOf(tinySpec(), d), [{ fault: 'kill', at: 5, params: { part: 'db' } }], {}, NO_RETRY)
  assert.strictEqual(epOf(r, POST).errorRate[599], 1)
  assert.strictEqual(timeToRecover(r, { limit: 0.01, endpoint: POST }), null)
  assert.deepStrictEqual(eventsOf(r, 'failover'), [])
})

// Intent: a role names every part that plays it, so "all caches" is one fault; a dead cache is a miss, not an error
test('kill every cache node (role "cache"): lookups become misses that go to the database, and no request fails', () => {
  const r = run(roomyInput(), [{ fault: 'kill', at: 5, params: { role: 'cache', units: 'all' } }], {}, NO_RETRY)
  assert.ok(epOf(r, GET).errorRate.every((x) => x === 0))
  // every read now misses: 900 database reads a second instead of 180
  assert.ok(near(groupOf(r, 'db', 'reads_per_second').demand[60], 900, 1e-6) && near(groupOf(r, 'db', 'reads_per_second').demand[40], 180, 1e-6))
})

// Intent: a bad fault must stop the run with a message that says what to fix
test('kill: bad parameters are refused with a message', () => {
  const input = roomyInput()
  assert.throws(() => run(input, [{ fault: 'kill', at: 1, params: {} }]), /needs `part`/)
  assert.throws(() => run(input, [{ fault: 'kill', at: 1, params: { part: 'nope' } }]), /not a part/)
  assert.throws(() => run(input, [{ fault: 'kill', at: 1, params: { part: 'u' } }]), /not a part/)
  assert.throws(() => run(input, [{ fault: 'kill', at: 1, params: { role: 'queue' } }]), /no part/)
  assert.throws(() => run(input, [{ fault: 'kill', at: 1, params: { part: 'srvA', units: 0 } }]), /whole number/)
  assert.throws(() => run(input, [{ fault: 'kill', at: 1, params: { part: 'db', which: 'leader' } }]), /primary/)
})

// ---------- slow ----------

// Intent: "x times slower" cuts a part's capacity to 1/x AND stretches each request, and the speed comes back when it ends.
// By hand: 3 database units x 5,000 = 15,000 reads a second; 5 x slower is 3,000; a database read takes 8 ms, so 40 ms: +32 ms for a
// read that misses the cache (the read row is 0.2 of requests, so it sets the p99).
test('slow: the database at 5 x for 20 s has 1/5 of the capacity and 32 ms more per read, then goes back', () => {
  const r = run(roomyInput(), [{ fault: 'slow', at: 10, params: { part: 'db', factor: 5, forS: 20 } }], {}, NO_RETRY)
  const cap = groupOf(r, 'db', 'reads_per_second').capacity
  assert.deepStrictEqual([cap[99], cap[100], cap[299], cap[300]], [15000, 3000, 3000, 15000])
  const p99 = epOf(r, GET).p99Ms
  // and the node is then 56 % busy (180 / 3,000 reads + 100 / 200 writes on the same machines), so a read also waits its turn
  assert.ok(near(p99[150] - p99[50], 32 + p99WaitMs(3, 1000, 0.56), 0.05) && near(p99[350], p99[50], 1e-9))
  assert.deepStrictEqual(eventsOf(r, 'slow_start').map((e) => e.atS).concat(eventsOf(r, 'slow_end').map((e) => e.atS)), [10, 30])
})

// Intent: a slow part that is pushed past its reduced capacity queues, and a queue stops growing where a request would wait over 2 s.
// By hand: 200 x slower leaves 75 reads or 5 writes a second on the same nodes; 180 and 100 are asked, so the node is
// 2.4 + 20 = 22.4 x over. It holds 2 s of work: 2.4 / 22.4 of it is reads (16.07 of them), the rest writes (8.93).
test('slow: a store too slow for its load builds a queue of exactly 2 s of work, then drops what cannot wait', () => {
  const r = run(roomyInput(), [{ fault: 'slow', at: 10, params: { part: 'db', factor: 200 } }], {}, NO_RETRY)
  const q = peakQueue(r, { part: 'db' })
  assert.deepStrictEqual([q.part, q.limit], ['db', 'reads_per_second'])
  assert.ok(near(q.value, 150 * 2.4 / 22.4, 1e-6))
  // the two queues are 2 s of one machine's time together
  assert.ok(near(q.value / 75 + groupOf(r, 'db', 'writes_per_second').queue[599] / 5, 2, 1e-6))
  // 1 in 22.4 of the work is done: the rest of the database calls are lost once the queue is full, 20 % of reads make a call
  assert.ok(near(epOf(r, GET).errorRate[200], 0.2 * (1 - 1 / 22.4), 1e-6))
  assert.strictEqual(timeToRecover(r, { limit: 0.01 }), null)
})

// Intent: no slowdown can have a factor of 1 or below (that is not slower), and a duration must be positive
test('slow: bad parameters are refused', () => {
  const input = roomyInput()
  for (const params of [{ part: 'db' }, { part: 'db', factor: 1 }, { part: 'db', factor: 0.5 }, { part: 'db', factor: 5, forS: 0 }, { factor: 5 }]) {
    assert.throws(() => run(input, [{ fault: 'slow', at: 1, params }]), RangeError, JSON.stringify(params))
  }
})

// ---------- flush ----------

// the same drawing with a hot set of 7,200 keys (1 % of 720,000 records), so a refill is a visible curve
const flushSpec = () => tinySpec((p) => { p.data.entities[0].initial_records = 720000 })

// Intent: an emptied cache sends every lookup to the store, then refills as hot keys are asked for again. By hand: 900 lookups x
// 0.8 hit ratio = 720 hot lookups a second over 7,200 hot keys = 0.1 of the keys per second = 1 % per 100 ms step, so after n steps
// 1 - 0.99^n of them are back, and a lookup is answered with 0.8 x that. Reads that miss: 900 x (1 - 0.8 x warmth).
test('flush: lookups all miss at once (900 database reads, not 180), then the cache refills 1 % of its hot set per step', () => {
  const r = run(inputOf(flushSpec(), roomy()), [{ fault: 'flush', at: 10, params: {} }], {}, NO_RETRY)
  const reads = groupOf(r, 'db', 'reads_per_second').demand
  const warmth = partOf(r, 'cache').warmth
  assert.ok(near(reads[99], 180, 1e-6) && near(reads[100], 900, 1e-6))
  assert.deepStrictEqual([warmth[99], warmth[100], warmth[101]], [1, 0.01, 1 - 0.99 ** 2].map((x) => Math.round(x * 1e12) / 1e12))
  assert.ok(near(reads[101], 900 * (1 - 0.8 * 0.01), 1e-6))
  assert.ok(near(warmth[199], 1 - 0.99 ** 100, 1e-9))
  // the database has room, so a miss is only extra work: nobody fails
  assert.ok(epOf(r, GET).errorRate.every((x) => x === 0))
  assert.deepStrictEqual(eventsOf(r, 'cache_emptied').map((e) => [e.atS, e.part]), [[10, 'cache']])
  assert.strictEqual(partOf(r, 'db').warmth, null)
})

// Intent: only a cache can be flushed; a drawing with no cache has nothing to lose, which is not an error when no target is named
test('flush: naming a part that is not a cache is refused; flushing "every cache" of a drawing with none does nothing', () => {
  assert.throws(() => run(roomyInput(), [{ fault: 'flush', at: 1, params: { part: 'db' } }]), /not a cache/)
  const d = design(
    [client('u', 'user'), client('a', 'admin'), part('lb', 'load-balancer', { nodes: 2 }), server('srv', 10), part('db', 'sql-database', { replicas: 2 })],
    arrows(['u', 'lb'], ['a', 'lb'], ['lb', 'srv'], ['srv', 'db']),
  )
  const r = run(inputOf(tinySpec(), d), [{ fault: 'flush', at: 5, params: {} }])
  assert.deepStrictEqual(r.events, [])
})

// ---------- zone_down ----------

// Intent: a zone lost takes every part in it, and 1/n (rounded up) of every regional part. By hand: zones are zone-a and zone-b,
// so n = 2; the balancer (2 nodes) loses 1, the cache (2) loses 1, the database (3 units) loses 2, among them its primary.
test('zone_down: a zoned part dies whole; regional parts lose ceil(units / zones), the database its primary too', () => {
  const r = run(roomyInput(), [{ fault: 'zone_down', at: 5, params: { zone: 'zone-a' } }], {}, NO_RETRY)
  assert.deepStrictEqual(r.parts.map((p) => [p.id, p.aliveUnits[60]]), [['lb', 1], ['srvA', 0], ['srvB', 8], ['cache', 1], ['db', 1]])
  assert.deepStrictEqual(eventsOf(r, 'units_lost').map((e) => [e.part, e.detail.units, e.detail.primary]), [['lb', 1, false], ['srvA', 8, false], ['cache', 1, false], ['db', 2, true]])
  // by hand, step 60: srvA's half is lost and so is half of what the balancer, cache and database are asked: errors are real, and
  // they end when the health check at +10 s moves traffic to what is left
  assert.ok(epOf(r, GET).errorRate[60] > 0.5)
  assert.ok(epOf(r, GET).errorRate[149] > 0.5 && epOf(r, GET).errorRate[150] === 0)
  // writes wait for the promotion of the surviving replica
  assert.strictEqual(timeToRecover(r, { limit: 0.01, endpoint: POST }), 30)
})

// Intent: the other zone is lost instead: the same drawing is symmetric except for which server group dies
test('zone_down: the other zone kills the other group; a zone that holds no part is refused', () => {
  const r = run(roomyInput(), [{ fault: 'zone_down', at: 5, params: { zone: 'zone-b' } }], {}, NO_RETRY)
  assert.deepStrictEqual(r.parts.filter((p) => p.units === 8).map((p) => p.aliveUnits[60]), [8, 0])
  assert.throws(() => run(roomyInput(), [{ fault: 'zone_down', at: 5, params: { zone: 'zone-z' } }]), /not a zone/)
  assert.throws(() => run(roomyInput(), [{ fault: 'zone_down', at: 5, params: {} }]), /not a zone/)
})

// ---------- partition ----------

// Why this drawing: the cache sits in zone-b and srvA in zone-a, so the arrow srvA -> cache crosses the two zones
function crossZone() {
  return design(
    [client('u', 'user'), client('a', 'admin'), part('lb', 'load-balancer', { nodes: 2 }), server('srvA', 4, BOTH, 'zone-a'), server('srvB', 4, BOTH, 'zone-b'), part('cache', 'cache', { nodes: 1 }, 'zone-b'), part('db', 'sql-database', { replicas: 1 })],
    arrows(['u', 'lb'], ['a', 'lb'], ['lb', 'srvA'], ['lb', 'srvB'], ['srvA', 'cache'], ['srvA', 'db'], ['srvB', 'cache'], ['srvB', 'db']),
  )
}

// Intent: a cut arrow takes the caller's share of the callee's traffic. By hand: srvA (4 of the cache's 8 caller copies) cannot reach
// the cache, so half the lookups cannot be answered: hit ratio 0.8 x 0.5 = 0.4, so reads that go to the database are 900 x 0.6 = 540,
// not 180. A lookup that fails is a miss, so no request fails. The cut ends after 10 s.
test('partition: the arrow between two zones stops carrying half the cache lookups for the duration, then heals', () => {
  const r = run(inputOf(tinySpec(), crossZone()), [{ fault: 'partition', at: 10, params: { zones: ['zone-a', 'zone-b'], forS: 10 } }], {}, NO_RETRY)
  const reads = groupOf(r, 'db', 'reads_per_second').demand
  assert.ok(near(reads[99], 180, 1e-6) && near(reads[100], 540, 1e-6) && near(reads[199], 540, 1e-6) && near(reads[200], 180, 1e-6))
  assert.ok(epOf(r, GET).errorRate.every((x) => x === 0))
  assert.deepStrictEqual(r.events.map((e) => [e.atS, e.type]), [[10, 'partition_start'], [20, 'partition_end']])
  assert.deepStrictEqual(r.events[0].detail.parts, ['cache'])
})

// Intent: the drawing format says nothing about where a regional part's nodes sit, so a drawing whose arrows never cross the two
// zones feels nothing: the honest answer from the data it has (the URL shortener's drawings are all like this)
test('partition: a drawing with no arrow between the two zones is unaffected', async () => {
  const spec = await realProblem()
  const input = inputOf(spec, await realDesign('correct/kv-cache-three-zones'))
  const calm = run(input, [])
  const cut = run(input, [{ fault: 'partition', at: 10, params: { zones: ['zone-a', 'zone-b'] } }])
  assert.deepStrictEqual(cut.parts, calm.parts)
  assert.deepStrictEqual(cut.endpoints, calm.endpoints)
  assert.deepStrictEqual(cut.events[0].detail.parts, [])
})

// Intent: a partition needs two different zones that exist
test('partition: bad zones are refused', () => {
  const input = inputOf(tinySpec(), crossZone())
  for (const zones of [['zone-a'], ['zone-a', 'zone-a'], ['zone-a', 'zone-q'], 'zone-a']) {
    assert.throws(() => run(input, [{ fault: 'partition', at: 1, params: { zones } }]), RangeError, JSON.stringify(zones))
  }
})
