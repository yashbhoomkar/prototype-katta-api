// tests: the HLD judge's steady engine (backend/judge2/hld/engine): demand, capacity, busy %, drops, latency, the hot key, units
// removed and the breaking point. Why: every Doesn't Scale and Not Fault Tolerant verdict is a comparison of these numbers with
// 100 % and with the problem's targets, so a number that is off moves a verdict. Each expected figure is worked out by hand in
// the test (the tiny problem: 1,000 requests a second, 900 reads and 100 writes, hit ratio 0.8, so a miss is 0.2).
const { test } = require('node:test')
const assert = require('node:assert')
const { computePaths } = require('../judge2/hld/route')
const { computeCosts } = require('../judge2/hld/costs')
const { runSteady, breakingPoint, erlangC, p99WaitMs, MAX_RHO, BUSY_CAP } = require('../judge2/hld/engine')
const { capacity, tinySpec, client, server, part, arrows, design, realProblem, realDesign, near } = require('./judge2-hld-kit')

const GET = 'GET /items/{id}'
const POST = 'POST /items'
const VIRAL = { endpoint: 'GET /links/{code}', share: 0.3 }

// Why a helper: the engine's input is the output of three earlier steps; every test builds it the same way
const inputOf = (spec, d) => {
  const paths = computePaths(spec, d)
  return { spec, design: d, paths, costs: computeCosts(spec, d, paths), capacity }
}
const steady = (spec, d, scenario) => runSteady(inputOf(spec, d), scenario)
const partOf = (report, id) => report.parts.find((p) => p.id === id)
const groupOf = (report, id, limit) => partOf(report, id).groups.find((g) => g.limit === limit)
const endpointOf = (report, key) => report.endpoints.find((e) => e.key === key)

// the plan's walk-through shape on the tiny problem: balancer, `copies` servers, a one-node cache, a database with 1 replica
function walkthrough(copies = 3) {
  return design(
    [client('u', 'user'), client('a', 'admin'), part('lb', 'load-balancer', { nodes: 2 }), server('srv', copies), part('cache', 'cache', { nodes: 1 }), part('db', 'sql-database', { replicas: 1 })],
    arrows(['u', 'lb'], ['a', 'lb'], ['lb', 'srv'], ['srv', 'cache'], ['srv', 'db']),
  )
}

// ---------- the queue ----------

// Intent: the queue maths is the one place a wrong formula would hide behind plausible numbers, so pin it to values done by hand
test('Erlang C: one server waits with chance rho; two servers at 1 erlang wait with chance 1/3', () => {
  // M/M/1: the chance an arrival waits is its busy share
  assert.ok(near(erlangC(1, 0.5), 0.5))
  // M/M/2, a = 1: ((1^2/2!) x (2/(2-1))) / (1 + 1 + 1) = 1/3
  assert.ok(near(erlangC(2, 1), 1 / 3))
})

// Intent: p99 of the wait is closed form, and zero while fewer than 1 % of requests wait at all
test('p99 wait: M/M/1 at 50 % busy and 200 a second is ln(50) / 100 s; a lightly loaded big group waits not at all', () => {
  // C = 0.5, so ln(0.5 / 0.01) / (1 x 200 x 0.5) = 3.912 / 100 s = 39.12 ms
  assert.ok(near(p99WaitMs(1, 200, 0.5), (Math.log(50) / 100) * 1000, 1e-9))
  // 66 copies at 30 %: far fewer than 1 % of arrivals wait
  assert.strictEqual(p99WaitMs(66, 200, 0.3), 0)
  assert.strictEqual(p99WaitMs(4, 200, 0), 0)
})

// Intent: a part over 100 % still gets a finite, rising number (the verdict comes from its busy share, not from this)
test('p99 wait rises with busy share and stays finite above 100 %', () => {
  const a = p99WaitMs(6, 200, 0.7)
  const b = p99WaitMs(6, 200, 0.9)
  const c = p99WaitMs(6, 200, 5)
  assert.ok(a < b && b < c && Number.isFinite(c))
  // above 100 % it is the 99 % figure, whatever the demand
  assert.strictEqual(c, p99WaitMs(6, 200, MAX_RHO))
})

// ---------- demand, capacity, busy, drops on hand-made drawings ----------

// Intent: the plan's section 4 walk-through with numbers worked out by hand: demand = rate x count, capacity = value x units
test('walk-through: demand, capacity and busy % of every part, and the drops of a server group that is too small', () => {
  const r = steady(tinySpec(), walkthrough(3))
  // balancer: 1,000 a second over 2 nodes x 10,000 = 5 % busy
  assert.ok(near(groupOf(r, 'lb', 'requests_per_second').demand, 1000))
  assert.ok(near(groupOf(r, 'lb', 'requests_per_second').capacity, 20000))
  assert.ok(near(partOf(r, 'lb').busy, 0.05))
  // servers: 1,000 a second over 3 copies x 200 = 600: 166.7 % busy, so 400 a second are dropped
  const srv = groupOf(r, 'srv', 'requests_per_second')
  assert.ok(near(srv.demand, 1000) && near(srv.capacity, 600) && near(srv.busy, 1000 / 600) && near(srv.dropped, 400))
  assert.strictEqual(partOf(r, 'srv').over, true)
  // cache: 900 gets + 180 sets = 1,080 operations over 1 node x 80,000 = 1.35 %
  const cache = groupOf(r, 'cache', 'ops_per_second')
  assert.ok(near(cache.demand, 1080) && near(cache.busy, 1080 / 80000))
  // database, 1 primary + 1 replica, one machine for both: 180 reads over 2 x 5,000 = 1.8 % of each node, and 100 writes over
  // 1,000 = 10 % of each (the primary does them, the replica replays them), so each node is 11.8 % busy
  assert.ok(near(groupOf(r, 'db', 'reads_per_second').nodeShare, 0.018))
  assert.ok(near(groupOf(r, 'db', 'writes_per_second').nodeShare, 0.1))
  assert.ok(near(partOf(r, 'db').busy, 0.118))
  // the busiest part is the server group
  assert.deepStrictEqual([r.busiest.part, r.busiest.over], ['srv', true])
  // both endpoints go through the servers, which drop 400 of 1,000, so each loses 40 %; nothing else drops
  for (const key of [GET, POST]) assert.ok(near(endpointOf(r, key).errorRate, 0.4))
  assert.ok(near(endpointOf(r, GET).dropped, 360) && near(endpointOf(r, POST).dropped, 40))
})

// Intent: a design with enough servers is under 100 %, drops nothing and its p99 is the sum along the path plus the hops
test('with 6 servers (1,200 a second) the group is 83.3 % busy, nothing drops, and p99 is the hops, parts and waits added up', () => {
  const r = steady(tinySpec(), walkthrough(6))
  assert.ok(near(partOf(r, 'srv').busy, 1000 / 1200))
  assert.deepStrictEqual([r.busiest.part, r.busiest.over, r.unmodelled], ['srv', false, []])
  for (const e of r.endpoints) assert.deepStrictEqual([e.errorRate, e.dropped], [0, 0])
  // read: balancer 1 hop + 1 ms; server 1 + 10 ms plus its queue wait; cache get 1 + 1; database read (0.2 of the reads) 1 + 8;
  // cache set (0.2) 1 + 1. Only the server group (and the database write) is busy enough to make a request wait noticeably; the
  // cache's 1.35 % adds about 0.004 ms a call, so the comparison allows 0.05 ms.
  const serverWait = p99WaitMs(6, 200, 1000 / 1200)
  assert.ok(serverWait > 0)
  // the database nodes are 11.8 % busy (writes and reads together), just enough for a few reads to wait
  assert.ok(near(endpointOf(r, GET).p99Ms, 2 + 11 + 2 + 9 + 2 + serverWait + p99WaitMs(2, 5000, 0.118), 0.05))
  // write: balancer 2; server 11 + wait; database write 1 + 15 + the wait of one primary at 11.8 % busy
  // (10 % writes + 1.8 % reads on the same machine)
  assert.ok(near(endpointOf(r, POST).p99Ms, 2 + 11 + serverWait + 16 + p99WaitMs(1, 1000, 0.118), 0.05))
  assert.strictEqual(endpointOf(r, GET).withinTarget, true)
})

// Intent: three server groups side by side are alternatives (a request goes to one), so they must not be added as if in a row
test('server groups behind one balancer are side by side: p99 counts one of them, not all', () => {
  const d = design(
    [client('u', 'user'), client('a', 'admin'), part('lb', 'load-balancer', { nodes: 2 }), server('s1', 3), server('s2', 3), part('cache', 'cache', {}), part('db', 'sql-database', { replicas: 1 })],
    arrows(['u', 'lb'], ['a', 'lb'], ['lb', 's1'], ['lb', 's2'], ['s1', 'cache'], ['s2', 'cache'], ['s1', 'db'], ['s2', 'db']),
  )
  const r = steady(tinySpec(), d)
  // each group takes 500 a second over 3 x 200 = 600: 83.3 % busy, the same as 6 servers in one group, with c = 3
  assert.ok(near(partOf(r, 's1').busy, 500 / 600))
  // the database is 11.8 % busy here too
  assert.ok(near(endpointOf(r, GET).p99Ms, 2 + 11 + 2 + 9 + 2 + p99WaitMs(3, 200, 500 / 600) + p99WaitMs(2, 5000, 0.118), 0.05))
  // losses add across the groups: a request is in one of them
})

// Intent: with units removed (a copy lost) the same drawing has less capacity; with none left the part is down
test('units removed lower capacity; every unit removed takes the part down and loses all it carries', () => {
  const spec = tinySpec()
  const d = walkthrough(6)
  // 4 of 6 copies left: 800 a second for 1,000 asked = 125 %, 200 dropped
  const r4 = steady(spec, d, { removed: { srv: 2 } })
  const g = groupOf(r4, 'srv', 'requests_per_second')
  assert.ok(near(g.units, 4) && near(g.capacity, 800) && near(g.busy, 1.25) && near(g.dropped, 200))
  assert.ok(near(endpointOf(r4, GET).errorRate, 0.2))
  // all 6 removed: the part is down, busy is the cap, everything is lost
  const r0 = steady(spec, d, { removed: { srv: 6 } })
  assert.deepStrictEqual([partOf(r0, 'srv').down, partOf(r0, 'srv').busy], [true, BUSY_CAP])
  assert.ok(near(endpointOf(r0, GET).errorRate, 1) && near(endpointOf(r0, POST).errorRate, 1))
  // removing nothing, or naming the part with 0, changes nothing
  assert.deepStrictEqual(steady(spec, d, { removed: { srv: 0 } }), steady(spec, d))
})

// Intent: busy share is linear in the multiplier, which is what the breaking point relies on
test('the multiplier scales demand: 2 x the load is 2 x the busy %', () => {
  const spec = tinySpec()
  const one = steady(spec, walkthrough(6))
  const two = steady(spec, walkthrough(6), { multiplier: 2 })
  assert.ok(near(partOf(two, 'srv').busy, 2 * partOf(one, 'srv').busy))
  assert.ok(near(endpointOf(two, GET).rate, 1800))
  // 2,000 over 1,200 = 166.7 %: 800 a second dropped
  assert.ok(near(groupOf(two, 'srv', 'requests_per_second').dropped, 800))
})

// ---------- shared (account and namespace) limits, and the function cap ----------

// Intent: api-gateway limits are one budget per account, so two gateways in a drawing share it (22 section 5, row 28)
test('two api gateways share one account budget: the busy % is the total demand over one 10,000 a second', () => {
  const d = design(
    [client('u', 'user'), client('a', 'admin'), part('gw1', 'api-gateway', {}), part('gw2', 'api-gateway', {}), server('srv', 200)],
    arrows(['u', 'gw1'], ['a', 'gw2'], ['gw1', 'srv'], ['gw2', 'srv']),
  )
  const spec = tinySpec()
  // 900 reads through gw1 and 100 writes through gw2: 1,000 of 10,000 = 10 % for both
  const r1 = steady(spec, d)
  assert.ok(near(partOf(r1, 'gw1').busy, 0.1) && near(partOf(r1, 'gw2').busy, 0.1))
  assert.ok(near(groupOf(r1, 'gw1', 'requests_per_second').pooledDemand, 1000))
  // 20 x the load: 18,000 + 2,000 = 20,000 over 10,000 = 200 % for both, and half of each one's requests are dropped
  const r20 = steady(spec, d, { multiplier: 20 })
  assert.ok(near(partOf(r20, 'gw1').busy, 2) && near(partOf(r20, 'gw2').busy, 2))
  assert.ok(near(groupOf(r20, 'gw1', 'requests_per_second').dropped, 9000) && near(groupOf(r20, 'gw2', 'requests_per_second').dropped, 1000))
  assert.ok(near(endpointOf(r20, GET).errorRate, 0.5))
})

// Intent: row 31 (function account cap 250, estimate) and the per-function ceiling of 100 environments
test('functions: one function is capped at 100 environments, and all functions together at 250', () => {
  const fn = (id, copies) => ({ id, kind: 'function', name: id, zone: null, sizes: { copies }, serves: [GET, POST] })
  const spec = tinySpec()
  // one function asking for 200 environments gets 100: 100 x 10 = 1,000 a second, so 1,000 asked is exactly 100 %
  const one = steady(spec, design([client('u', 'user'), client('a', 'admin'), part('lb', 'load-balancer', {}), fn('f1', 200)], arrows(['u', 'lb'], ['a', 'lb'], ['lb', 'f1'])))
  assert.ok(near(groupOf(one, 'f1', 'requests_per_second').units, 100) && near(partOf(one, 'f1').busy, 1) && partOf(one, 'f1').over === false)
  // three functions at 100 each ask for 300 of the account's 250: each gets 250/3, so 833.3 a second; each is asked 333.3: 40 %
  const three = steady(spec, design(
    [client('u', 'user'), client('a', 'admin'), part('lb', 'load-balancer', {}), fn('f1', 100), fn('f2', 100), fn('f3', 100)],
    arrows(['u', 'lb'], ['a', 'lb'], ['lb', 'f1'], ['lb', 'f2'], ['lb', 'f3']),
  ))
  assert.ok(near(groupOf(three, 'f2', 'requests_per_second').capacity, 250 / 3 * 10, 1e-6))
  assert.ok(near(partOf(three, 'f2').busy, 1000 / 3 / (2500 / 3), 1e-6))
})

// ---------- the hot key ----------

// Intent: without a cache the hot key's reads all land on one partition (22 section 4, the viral link)
test('hot key, no cache: one key-value partition carries the key on top of its even share and drops what it cannot carry', () => {
  const d = design(
    [client('u', 'user'), client('a', 'admin'), part('lb', 'load-balancer', { nodes: 2 }), server('srv', 60), part('db', 'key-value-store', { shards: 4 })],
    arrows(['u', 'lb'], ['a', 'lb'], ['lb', 'srv'], ['srv', 'db']),
  )
  const spec = tinySpec()
  // 10 x the load: 9,000 reads a second over 4 x 3,000 = 75 % on average
  // the key takes half of the reads, 4,500; the other 4,500 spread over 4 partitions, 1,125 each; the key's partition has 5,625 of 3,000
  const r = steady(spec, d, { multiplier: 10, hotKey: { endpoint: GET, share: 0.5 } })
  const reads = groupOf(r, 'db', 'reads_per_second')
  assert.ok(near(reads.busy, 5625 / 3000) && near(reads.hotUnit.demand, 5625) && near(reads.hotUnit.capacity, 3000))
  // the partition loses 5,625 - 3,000 = 2,625 of the 9,000 reads asked
  assert.ok(near(reads.dropped, 2625) && near(endpointOf(r, GET).errorRate, 2625 / 9000))
  assert.strictEqual(r.busiest.part, 'db')
  // the same load with no hot key is fine: 75 %
  assert.ok(near(groupOf(steady(spec, d, { multiplier: 10 }), 'db', 'reads_per_second').busy, 0.75))
  // the writes (not hot) spread over 4 x 1,000: 1,000 of 4,000
  assert.ok(near(groupOf(r, 'db', 'writes_per_second').busy, 0.25))
})

// Intent: a cache answers the hot key (it is always a hit), so the store never sees it; the cache's own node carries it
test('hot key, with a cache: the store sees none of it and the cache node carries it', () => {
  const d = design(
    [client('u', 'user'), client('a', 'admin'), part('lb', 'load-balancer', { nodes: 2 }), server('srv', 60), part('cache', 'cache', { nodes: 2 }), part('db', 'key-value-store', { shards: 4 })],
    arrows(['u', 'lb'], ['a', 'lb'], ['lb', 'srv'], ['srv', 'cache'], ['srv', 'db']),
  )
  const r = steady(tinySpec(), d, { multiplier: 10, hotKey: { endpoint: GET, share: 0.5 } })
  // cache: 9,000 gets + 1,800 sets = 10,800 a second. The hot key's requests are 4,500 gets (and no sets, it is always a hit);
  // the other requests are 10,800 - 5,400 = 5,400 spread over 2 nodes = 2,700; the key's node has 2,700 + 4,500 = 7,200 of 80,000
  const cache = groupOf(r, 'cache', 'ops_per_second')
  assert.ok(near(cache.hotUnit.demand, 7200) && near(cache.hotUnit.busy, 0.09) && near(cache.busy, 0.09))
  // store: only the misses of the other reads, 1,800 of 12,000; no hot unit at all
  const reads = groupOf(r, 'db', 'reads_per_second')
  assert.ok(near(reads.demand, 1800) && near(reads.busy, 0.15) && reads.hotUnit === null)
  for (const e of r.endpoints) assert.strictEqual(e.errorRate, 0)
})

// Intent: a hot key that is under 1 % of the endpoint's requests cannot set its p99; from 1 % up the key's own partition does
test('a hot key under 1 % of the endpoint does not set its p99; one of 5 % does, through its own partition\'s queue', () => {
  const d = design(
    [client('u', 'user'), client('a', 'admin'), part('lb', 'load-balancer', { nodes: 2 }), server('srv', 60), part('db', 'key-value-store', { shards: 4 })],
    arrows(['u', 'lb'], ['a', 'lb'], ['lb', 'srv'], ['srv', 'db']),
  )
  const spec = tinySpec()
  const at = (hotKey) => steady(spec, d, { multiplier: 10, hotKey })
  const none = at(undefined)
  const rare = at({ endpoint: GET, share: 0.005 })
  const some = at({ endpoint: GET, share: 0.05 })
  // 9,000 reads over 4 partitions of 3,000 = 75 %. The 5 % key is 450 reads: its partition has (9,000 - 450) / 4 + 450 = 2,587.5
  assert.ok(near(groupOf(some, 'db', 'reads_per_second').hotUnit.demand, 2587.5))
  // the 0.5 % key is under 1 % of the opens: the partition is busier but the p99 is the one of the 75 % group
  assert.strictEqual(endpointOf(rare, GET).p99Ms, endpointOf(none, GET).p99Ms)
  // the 5 % key's requests are 1 in 20, so the p99 is theirs: one partition (M/M/1) at 86.25 %, slower than 4 partitions at 75 %
  assert.ok(endpointOf(some, GET).p99Ms > endpointOf(none, GET).p99Ms)
  assert.ok(near(endpointOf(some, GET).p99Ms - endpointOf(none, GET).p99Ms, p99WaitMs(1, 3000, 2587.5 / 3000) - p99WaitMs(4, 3000, 0.75), 1e-6))
})

// ---------- the breaking point ----------

// Intent: the multiplier at which the first part reaches 100 %, found without a search, and the part that breaks first
test('breaking point: 6 servers do 1,200 a second, so 1.2 x the load breaks them first', () => {
  const spec = tinySpec()
  const inp = inputOf(spec, walkthrough(6))
  const bp = breakingPoint(inp)
  assert.deepStrictEqual([bp.multiplier, bp.part, bp.limit, bp.hotUnit], [1.2, 'srv', 'requests_per_second', false])
  // at the point it is exactly 100 %, not over; a hair above it is over
  assert.strictEqual(runSteady(inp, { multiplier: bp.multiplier }).busiest.over, false)
  assert.strictEqual(runSteady(inp, { multiplier: bp.multiplier * 1.0001 }).busiest.over, true)
})

// Intent: with a hot key the first thing to break can be the key's own partition; units removed move the point
test('breaking point with a hot key names the hot partition; with units removed it moves down', () => {
  const d = design(
    [client('u', 'user'), client('a', 'admin'), part('lb', 'load-balancer', { nodes: 2 }), server('srv', 60), part('db', 'key-value-store', { shards: 4 })],
    arrows(['u', 'lb'], ['a', 'lb'], ['lb', 'srv'], ['srv', 'db']),
  )
  const inp = inputOf(tinySpec(), d)
  // at 1 x with half the reads on one key: partition (900 - 450) / 4 + 450 = 562.5 of 3,000 = 18.75 %, so 1 / 0.1875
  const bp = breakingPoint(inp, { hotKey: { endpoint: GET, share: 0.5 } })
  assert.ok(near(bp.multiplier, 1 / 0.1875, 1e-6))
  assert.deepStrictEqual([bp.part, bp.hotUnit], ['db', true])
  assert.strictEqual(runSteady(inp, { multiplier: bp.multiplier, hotKey: { endpoint: GET, share: 0.5 } }).busiest.over, false)
  // without the key the servers are the busiest: 1,000 of 60 x 200 = 12,000 is 8.3 %, above the reads' 900 of 12,000 (7.5 %) and
  // the writes' 100 of 4,000 (2.5 %), so they break at 12 x
  const plain = breakingPoint(inp)
  assert.deepStrictEqual([plain.multiplier, plain.part], [12, 'srv'])
  // a part with no units left that is asked for something breaks at once
  assert.strictEqual(breakingPoint(inp, { removed: { srv: 60 } }).multiplier, 0)
})

// ---------- guards ----------

// Intent: a bad Scenario is a bug in the caller and must stop loudly, not give a quiet wrong verdict
test('a bad scenario is refused', () => {
  const inp = inputOf(tinySpec(), walkthrough(6))
  assert.throws(() => runSteady(inp, { multiplier: 0 }), RangeError)
  assert.throws(() => runSteady(inp, { multiplier: Infinity }), RangeError)
  assert.throws(() => runSteady(inp, { hotKey: { endpoint: 'GET /nope', share: 0.3 } }), RangeError)
  assert.throws(() => runSteady(inp, { hotKey: { endpoint: GET, share: 1.5 } }), RangeError)
  assert.throws(() => runSteady(inp, { removed: { ghost: 1 } }), RangeError)
  assert.throws(() => runSteady(inp, { removed: { u: 1 } }), RangeError)
  assert.throws(() => runSteady(inp, { removed: { srv: -1 } }), RangeError)
})

// Intent: an op the judge has no limit for carries no load and is said so, never silently counted as a number
test('an op the engine does not model is listed and adds no load', () => {
  const spec = tinySpec((p, h) => h.costs[GET].push({ role: 'db', op: 'scan', count: 1 }))
  const r = steady(spec, walkthrough(6))
  assert.deepStrictEqual(r.unmodelled, [{ part: 'db', op: 'scan' }])
  assert.ok(near(groupOf(r, 'db', 'reads_per_second').demand, 180))
})

// Intent: an endpoint no part serves has no route; every request fails (the shape rules say why in H6)
test('an endpoint no server lists in its Serves list fails every request', () => {
  const d = design(
    [client('u', 'user'), client('a', 'admin'), part('lb', 'load-balancer', {}), server('srv', 6, [GET]), part('db', 'sql-database', {})],
    arrows(['u', 'lb'], ['a', 'lb'], ['lb', 'srv'], ['srv', 'db']),
  )
  const r = steady(tinySpec(), d)
  assert.deepStrictEqual([endpointOf(r, POST).served, endpointOf(r, POST).errorRate, endpointOf(r, POST).withinTarget], [false, 1, false])
  assert.deepStrictEqual([endpointOf(r, GET).served, endpointOf(r, GET).errorRate], [true, 0])
})

// Intent: 22 section 5, "no randomness": the same input gives a deep-equal report, and a report cannot be changed afterwards
test('the same input twice gives deep-equal frozen reports', () => {
  const inp = inputOf(tinySpec(), walkthrough(3))
  const sc = { multiplier: 2.5, hotKey: { endpoint: GET, share: 0.3 }, removed: { srv: 1 } }
  const a = runSteady(inp, sc)
  const b = runSteady(inp, { removed: { srv: 1 }, hotKey: { share: 0.3, endpoint: GET }, multiplier: 2.5 })
  assert.deepStrictEqual(a, b)
  assert.ok(Object.isFrozen(a) && Object.isFrozen(a.parts[0]))
  assert.deepStrictEqual(breakingPoint(inp, sc), breakingPoint(inp, sc))
})

// ---------- the URL shortener's own designs ----------

// Why a table: the same four loads are asked of every drawing, and the expected outcome of each is the one the design files
// say in their `why` (22 section 6.2). peak = 4,000 a second, rush = 3 x, viral = 3 x with 30 % of the opens on one code.
async function realReports(file) {
  const spec = await realProblem()
  const inp = inputOf(spec, await realDesign(file))
  return {
    inp,
    peak: runSteady(inp),
    rush: runSteady(inp, { multiplier: 3 }),
    viral: runSteady(inp, { multiplier: 3, hotKey: VIRAL }),
  }
}
// a load passes when no part is over 100 %, every p99 is within its target and the error rate is within the problem's 1 %
const passes = (r) => !r.busiest.over && r.endpoints.every((e) => e.withinTarget && e.errorRate <= 0.01)

// Intent: the 3 correct designs are the calibration: they must pass the peak, 3 x and the viral link
for (const file of ['correct/kv-cache-three-zones', 'correct/sql-replicas-two-zones', 'correct/cdn-sql-cache']) {
  test(`${file}: passes the peak, rush hour (3 x) and the viral link`, async () => {
    const { inp, peak, rush, viral } = await realReports(file)
    for (const r of [peak, rush, viral]) assert.ok(passes(r), JSON.stringify([r.busiest, r.endpoints.map((e) => [e.key, e.p99Ms, e.errorRate])]))
    // headroom (H-G09) wants 2 x or more before anything breaks
    assert.ok(breakingPoint(inp).multiplier >= 2)
    // the servers are the busiest part at 3 x; 66 copies do 13,200 a second, 12,000 asked = 90.9 %; behind the CDN far less
    if (file !== 'correct/cdn-sql-cache') assert.ok(near(rush.busiest.busy, 12000 / 13200, 1e-6))
    // H-G12: every part, losing one unit in turn, still carries the peak
    for (const p of peak.parts) {
      const r = runSteady(inp, { removed: { [p.id]: 1 } })
      assert.ok(passes(r), `${file} loses one unit of ${p.id}`)
    }
  })
}

// Intent: the CDN takes 80 % of the opens, so the origin sees 0.2 x 3,960 + 40 = 832 a second over 3 x 12 copies
test('cdn-sql-cache: only the CDN miss share reaches the servers', async () => {
  const { peak } = await realReports('correct/cdn-sql-cache')
  assert.ok(near(partOf(peak, 'api_a').busy, 832 / 7200, 1e-6))
  assert.ok(near(groupOf(peak, 'cdn', 'requests_per_second').demand, 3960, 1e-6))
})

// Intent: too-few-servers must fail the peak: 12 copies do 2,400 a second against 4,000
test('wrong/too-few-servers fails at the peak and at 3 x', async () => {
  const { inp, peak, rush } = await realReports('wrong/too-few-servers')
  assert.ok(near(peak.busiest.busy, 4000 / 2400, 1e-6) && peak.busiest.over)
  assert.ok(near(endpointOf(peak, 'GET /links/{code}').errorRate, 1 - 2400 / 4000, 1e-6))
  assert.ok(!passes(peak) && !passes(rush))
  assert.ok(near(breakingPoint(inp).multiplier, 0.6, 1e-6))
})

// Intent: thin-servers passes the peak but not 3 x (24 copies = 4,800 a second against 12,000)
test('wrong/thin-servers passes the peak (83 %) and fails rush hour (250 %)', async () => {
  const { inp, peak, rush } = await realReports('wrong/thin-servers')
  assert.ok(passes(peak) && near(peak.busiest.busy, 4000 / 4800, 1e-6))
  assert.ok(!passes(rush) && near(rush.busiest.busy, 2.5, 1e-6))
  assert.ok(breakingPoint(inp).multiplier < 2)
})

// Intent: the viral link: without a cache one table partition takes the code (11,880 x 0.3 = 3,564 reads a second, 3,000 a partition)
test('wrong/no-cache-hot-partition passes 3 x but fails the viral link, on the key\'s partition', async () => {
  const { inp, peak, rush, viral } = await realReports('wrong/no-cache-hot-partition')
  assert.ok(passes(peak) && passes(rush))
  // 11,880 reads; (11,880 - 3,564) / 8 = 1,039.5 on every partition, plus 3,564 on the key's: 4,603.5 of 3,000
  assert.ok(near(viral.busiest.busy, 4603.5 / 3000, 1e-6))
  assert.deepStrictEqual([viral.busiest.part, viral.busiest.limit, viral.busiest.over], ['store', 'reads_per_second', true])
  assert.ok(!passes(viral))
  assert.deepStrictEqual(breakingPoint(inp, { hotKey: VIRAL }).hotUnit, true)
})

// Intent: one-cache-node is fine while the cache is up (the steady viral load does not fail it); it fails when its only node is lost
test('wrong/one-cache-node holds the viral link while the node is up and fails when the only node is lost', async () => {
  const { inp, peak, viral } = await realReports('wrong/one-cache-node')
  assert.ok(passes(peak) && passes(viral))
  const lost = runSteady(inp, { removed: { cache: 1 } })
  assert.ok(partOf(lost, 'cache').down && !passes(lost))
  assert.ok(near(endpointOf(lost, 'GET /links/{code}').errorRate, 1))
})

// Intent: sql-no-cache-slow-db is a correct design at every steady load (the slow database is a timeline fault, H5)
test('wrong/sql-no-cache-slow-db passes every steady load', async () => {
  const { peak, rush, viral } = await realReports('wrong/sql-no-cache-slow-db')
  assert.ok(passes(peak) && passes(rush) && passes(viral))
})

// ---------- item sizes (`bytes`, 21 section 13 row 73) ----------

const bigItems = () => tinySpec((p, h) => {
  h.costs[GET][2].bytes = 10240
  h.costs[POST][1].bytes = 10240
})
// Why 16 partitions: enough that neither size makes a queue (1 erlang of writes at most), so any latency change would be the calls
const kvShape = () => design(
  [client('u', 'user'), client('a', 'admin'), part('lb', 'load-balancer', { nodes: 2 }), server('srv', 8), part('cache', 'cache', { nodes: 2 }), part('db', 'key-value-store', { shards: 16 })],
  arrows(['u', 'lb'], ['a', 'lb'], ['lb', 'srv'], ['srv', 'cache'], ['srv', 'db']),
)

// Intent: demand on the limit is rate x calls x units; the calls, and so the p99 of a drawing with no queue, do not move
test('a 10 KB item spends 3 read and 10 write units, and leaves calls, errors and latency alone', () => {
  const small = steady(tinySpec(), kvShape())
  const big = steady(bigItems(), kvShape())
  // reads: 900 x 0.2 misses = 180 calls = 540 units; writes: 100 calls = 1,000 units of 16 x 1,000
  assert.ok(near(groupOf(big, 'db', 'reads_per_second').demand, 540))
  assert.ok(near(groupOf(big, 'db', 'writes_per_second').demand, 1000))
  assert.ok(near(groupOf(big, 'db', 'writes_per_second').busy, 1000 / 16000))
  assert.ok(near(groupOf(small, 'db', 'reads_per_second').demand, 180))
  for (const key of [GET, POST]) {
    const [a, b] = [endpointOf(small, key), endpointOf(big, key)]
    assert.deepStrictEqual(b.path.map((l) => [l.part, l.op, l.count, l.ms]), a.path.map((l) => [l.part, l.op, l.count, l.ms]))
    assert.deepStrictEqual([b.p99Ms, b.errorRate], [a.p99Ms, a.errorRate])
  }
})

// Intent: the hot key's own partition is loaded in units too, or a large viral item would look a third as heavy as it is
test('hot key: the key\'s own reads and the even spread are both counted in units', () => {
  const d = design(
    [client('u', 'user'), client('a', 'admin'), part('lb', 'load-balancer', { nodes: 2 }), server('srv', 8), part('db', 'key-value-store', { shards: 4 })],
    arrows(['u', 'lb'], ['a', 'lb'], ['lb', 'srv'], ['srv', 'db']),
  )
  const r = steady(bigItems(), d, { hotKey: { endpoint: GET, share: 0.5 } })
  // 900 reads x 3 = 2,700 units; half on one key = 1,350 on its owner, the other 1,350 over 4 partitions = 337.5 each
  const reads = groupOf(r, 'db', 'reads_per_second')
  assert.ok(near(reads.hotUnit.demand, 1350 + 1350 / 4))
  assert.ok(near(reads.demand, 2700))
})
