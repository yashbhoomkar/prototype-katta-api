// tests: the traffic simulator (services/simulator.js), a pure function with no database: each rule of API-DESIGN 3.3.3 with numbers worked out by hand
const { test } = require('node:test')
const assert = require('node:assert')
const path = require('path')
const { validateCanvas } = require('../models/Canvas')
const { loadComponents } = require('../services/componentStore')
const { simulate } = require('../services/simulator')

// the real components file is the fixture, so the numbers asserted here are the shipped teaching numbers
const LOOKUP = loadComponents(path.join(__dirname, '..', '..', 'content', 'components.json')).lookup

// builds a canvas from [id, component, props] and [from, to] lists, runs it through the real validator (so a test can never feed the
// simulator a document a save would refuse) and simulates it; the output is plain data, compared by hand-computed values
const design = (nodes, edges) => ({
  v: 1,
  nodes: nodes.map(([id, component, props]) => ({ id, component, pos: [0, 0, 0], ...(props && { props }) })),
  groups: [],
  edges: edges.map(([from, to]) => ({ from, to })),
})
const run = (nodes, edges) => {
  const checked = validateCanvas(design(nodes, edges), LOOKUP)
  assert.strictEqual(checked.error, undefined)
  return simulate(checked.doc, LOOKUP)
}
const codes = (r) => r.issues.map((i) => i.code)
const find = (r, code, node) => r.issues.find((i) => i.code === code && (node === undefined || i.node === node))
// the outputs are rounded to 2 decimals, so a hand-computed value is compared to that precision
const near = (actual, expected, tol = 0.011) => assert.ok(Math.abs(actual - expected) <= tol, `${actual} is not near ${expected}`)

// Intent: the basic chain, every number worked out by hand: a load balancer splits evenly, load adds up on the database, latencies add down the chain
test('client -> load balancer -> 2 servers -> SQL: split, utilisation, latency and the database SPOF', () => {
  const r = run(
    [['c', 'client', { rps: 1000, readRatio: 0.8 }], ['lb', 'load-balancer'], ['s1', 'server'], ['s2', 'server'], ['db', 'sql-database']],
    [['c', 'lb'], ['lb', 's1'], ['lb', 's2'], ['s1', 'db'], ['s2', 'db']]
  )
  // 800 reads + 200 writes a second leave the client; each server gets half
  assert.deepStrictEqual([r.nodes.lb.read, r.nodes.lb.write], [800, 200])
  assert.deepStrictEqual([r.nodes.s1.read, r.nodes.s1.write], [400, 100])
  assert.deepStrictEqual(r.edges.map((e) => e.rps), [1000, 500, 500, 500, 500])
  // a server is 2 instances x 500 = 1000 each way; reads and writes share the instances, so it is 400 / 1000 + 100 / 1000 = 0.5 busy
  // and its 20 ms becomes 20 / (1 - 0.5) = 40 ms
  assert.strictEqual(r.nodes.s1.utilisation, 0.5)
  assert.strictEqual(r.nodes.s1.instances, 2)
  assert.strictEqual(r.nodes.s1.status, 'ok')
  near(r.nodes.s1.latencyMs, 40)
  // 500 requests a second at 50 % busy: the server could take 1000 at this mix
  assert.strictEqual(r.nodes.s1.capacity, 1000)
  // both servers write to the one database: 800 / 5000 + 200 / 1000 = 0.16 + 0.2 = 0.36 busy
  assert.deepStrictEqual([r.nodes.db.read, r.nodes.db.write], [800, 200])
  assert.strictEqual(r.nodes.db.utilisation, 0.36)
  // mix 800/200 -> (800 x 5 + 200 x 10) / 1000 = 6 ms, x 1 / 0.64 = 9.375
  near(r.nodes.db.latencyMs, 9.375)
  // 1000 total requests a second at 36 % busy means the database could take 2777.78 at this mix
  assert.strictEqual(r.nodes.db.capacity, 2777.78)
  // read: lb 1 + (server 20 / 0.5 + database 5 / 0.64); write: lb 1 + (20 / 0.5 + 10 / 0.64)
  near(r.clients.c.readMs, 1 + 20 / 0.5 + 5 / 0.64)
  near(r.clients.c.writeMs, 1 + 20 / 0.5 + 10 / 0.64)
  // the only problem is that the database has no replica
  assert.deepStrictEqual(r.issues.map((i) => [i.severity, i.code, i.node]), [['warning', 'SINGLE_POINT_OF_FAILURE', 'db']])
  assert.match(r.issues[0].message, /no replica/)
})

// Intent: cache-aside, the contract's special case: the cache takes every read and only the misses reach the database; writes skip the cache
test('cache-aside: the database sees reads x (1 - hit ratio), the cache sees reads only', () => {
  const nodes = (cache) => [['c', 'client', { rps: 1000, readRatio: 0.9 }], ['s', 'server', { instances: 4 }], ['k', 'cache', cache], ['db', 'sql-database']]
  const edges = [['c', 's'], ['s', 'k'], ['s', 'db']]
  const r = run(nodes(), edges)
  assert.deepStrictEqual([r.nodes.k.read, r.nodes.k.write], [900, 0])
  assert.deepStrictEqual([r.nodes.db.read, r.nodes.db.write], [90, 100])
  assert.deepStrictEqual(r.edges.map((e) => e.rps), [1000, 900, 190])
  // several caches use the best hit ratio, and the new ratio is a setting
  const half = run(nodes({ hitRatio: 0.5 }), edges)
  assert.deepStrictEqual([half.nodes.db.read, half.nodes.db.write], [450, 100])
  // without a cache the database takes all 900 reads
  const bare = run([['c', 'client', { rps: 1000, readRatio: 0.9 }], ['s', 'server', { instances: 4 }], ['db', 'sql-database']], [['c', 's'], ['s', 'db']])
  assert.deepStrictEqual([bare.nodes.db.read, bare.nodes.db.write], [900, 100])
  // latency: server 20 (900 / 2000 + 100 / 2000 = 50 % busy -> /0.5) + cache 1 + 10 % of the database's 5 ms read, each stretched by how busy it is
  const s = 1 / (1 - 0.5)
  // the cache is 1.8 % busy, and the database 11.8 % busy (90 / 5000 + 100 / 1000), which slows its reads and writes
  near(r.clients.c.readMs, 20 * s + 1 / (1 - 0.018) + 0.1 * (5 / (1 - 0.118)), 0.02)
  // writes go to the database and never wait on the cache
  near(r.clients.c.writeMs, 20 * s + 10 / (1 - 0.118), 0.02)
})

// Intent: read-through, drawn as a cache that also points at the store: the cache forwards its own misses, so the server must send that
// store only writes, otherwise the misses would be counted twice (90 directly + 90 through the cache = 180)
test('cache-aside vs read-through: a cache with its own arrow to the store means the server sends that store only writes', () => {
  const nodes = [['c', 'client', { rps: 1000, readRatio: 0.9 }], ['s', 'server', { instances: 4 }], ['k', 'cache', { hitRatio: 0.9 }], ['db', 'sql-database']]
  const through = run(nodes, [['c', 's'], ['s', 'k'], ['s', 'db'], ['k', 'db']])
  // reads: only the cache's 90 misses reach the database (not 180); writes still go to it from the server
  assert.deepStrictEqual([through.nodes.db.read, through.nodes.db.write], [90, 100])
  assert.deepStrictEqual([through.nodes.k.read, through.nodes.k.write], [900, 0])
  // regression: without the cache -> database arrow the server sends the misses itself (today's cache-aside)
  const aside = run(nodes, [['c', 's'], ['s', 'k'], ['s', 'db']])
  assert.deepStrictEqual([aside.nodes.db.read, aside.nodes.db.write], [90, 100])
})

// Intent: a server with several caches must not count each read once per cache: the reads are split evenly, and the store only sees the
// misses of the mean hit ratio (the bug it guards: s -> k1 = 900 and s -> k2 = 900 for 900 reads)
test('a server calling several caches splits the reads between them and the store sees the mean miss rate', () => {
  const nodes = [['c', 'client', { rps: 1000, readRatio: 0.9 }], ['s', 'server', { instances: 4 }], ['k1', 'cache', { hitRatio: 0.9 }], ['k2', 'cache', { hitRatio: 0.5 }], ['db', 'sql-database']]
  const r = run(nodes, [['c', 's'], ['s', 'k1'], ['s', 'k2'], ['s', 'db']])
  // 900 reads split 450 / 450; the caches never get writes in this model
  assert.deepStrictEqual([r.nodes.k1.read, r.nodes.k1.write], [450, 0])
  assert.deepStrictEqual([r.nodes.k2.read, r.nodes.k2.write], [450, 0])
  // mean hit ratio 0.7: 900 x 0.3 = 270 reads miss, plus the 100 writes
  near(r.nodes.db.read, 1000 * 0.9 * (1 - 0.7))
  assert.strictEqual(r.nodes.db.write, 100)
  // WHY latency needs no special case: a read waits for each target in proportion to its read share, so with 1/2 each the client is charged
  // the mean of the two caches (not both in full) plus the store's read time (5 ms before queueing) for the 0.3 of reads that miss
  const k = (name) => r.nodes[name].latencyMs
  near(r.clients.c.readMs, r.nodes.s.latencyMs + 0.5 * k('k1') + 0.5 * k('k2') + 0.3 * (5 / (1 - r.nodes.db.utilisation)), 0.1)
  // read-through for k1 only: k1's own misses arrive through k1 (450 x 0.1), and k2, which does not point at the db, still has its misses
  // sent by the server (450 x 0.5); the old expectation (45) encoded the bug where k2's misses vanished
  const through = run(nodes, [['c', 's'], ['s', 'k1'], ['s', 'k2'], ['s', 'db'], ['k1', 'db']])
  assert.strictEqual(through.nodes.db.write, 100)
  near(through.nodes.db.read, 450 * 0.1 + 450 * 0.5)
})

// Intent: with several caches the store gets, straight from the server, the misses of exactly the caches that do not point at it; the bug
// it guards: any one cache pointing at the store zeroed the server's whole read share, so the other caches' misses vanished (db 250, not 500)
test('partial read-through: the server sends a store the misses of the caches that do not point at it', () => {
  const nodes = [['c', 'client', { rps: 1000, readRatio: 1 }], ['s', 'server', { instances: 4 }], ['a', 'cache', { hitRatio: 0.5 }], ['b', 'cache', { hitRatio: 0.5 }], ['db', 'sql-database']]
  const base = [['c', 's'], ['s', 'a'], ['s', 'b'], ['s', 'db']]
  // only cacheA forwards: 250 from cacheA's forwarding + 250 from cacheB's misses sent by the server directly
  const partial = run(nodes, [...base, ['a', 'db']])
  assert.deepStrictEqual([partial.nodes.a.read, partial.nodes.b.read], [500, 500])
  assert.strictEqual(partial.nodes.db.read, 500)
  // the direct server -> db arrow carries cacheB's 250 misses only (readRatio 1, so no writes)
  assert.strictEqual(partial.edges[3].rps, 250)
  // unequal hit ratios: each cache's own miss rate counts, so a 0.9 cache that forwards (50) and a 0.5 cache that does not (250) give 300
  const uneven = run([nodes[0], nodes[1], ['a', 'cache', { hitRatio: 0.9 }], nodes[3], nodes[4]], [...base, ['a', 'db']])
  near(uneven.nodes.db.read, 500 * 0.1 + 500 * 0.5)
  // every cache forwards: all 500 misses arrive through the caches and the server sends the store no reads (today's read-through)
  const all = run(nodes, [...base, ['a', 'db'], ['b', 'db']])
  assert.strictEqual(all.nodes.db.read, 500)
  assert.strictEqual(all.edges[3].rps, 0)
  // no cache forwards: plain cache-aside, 1 - mean hit ratio of the 1000 reads
  assert.strictEqual(run(nodes, base).nodes.db.read, 500)
})

// Intent: a server that calls a cache and some other part (not a store) is not cache-aside, so everything goes to both
test('a server calling a cache and a non-store sends everything to both', () => {
  const r = run([['c', 'client', { rps: 100, readRatio: 0.5 }], ['s', 'server', { instances: 4 }], ['k', 'cache'], ['x', 'external-service']], [['c', 's'], ['s', 'k'], ['s', 'x']])
  assert.deepStrictEqual([r.nodes.k.read, r.nodes.k.write], [50, 50])
  assert.deepStrictEqual([r.nodes.x.read, r.nodes.x.write], [50, 50])
})

// Intent: a CDN answers its hit ratio of the reads; misses and every write go on to the origin
test('a CDN forwards the misses and all writes', () => {
  const r = run([['c', 'client', { rps: 1000, readRatio: 0.9 }], ['cdn', 'cdn'], ['s', 'server', { instances: 10 }]], [['c', 'cdn'], ['cdn', 's']])
  assert.deepStrictEqual([r.nodes.cdn.read, r.nodes.cdn.write], [900, 100])
  // default hit ratio 0.8: 180 reads miss, plus 100 writes
  assert.deepStrictEqual([r.nodes.s.read, r.nodes.s.write], [180, 100])
  assert.deepStrictEqual(r.edges.map((e) => e.rps), [1000, 280])
  const wide = run([['c', 'client', { rps: 1000, readRatio: 0.9 }], ['cdn', 'cdn', { hitRatio: 0.99 }], ['s', 'server', { instances: 10 }]], [['c', 'cdn'], ['cdn', 's']])
  assert.deepStrictEqual([wide.nodes.s.read, wide.nodes.s.write], [9, 100])
  // reads wait for the origin only on a miss: 10 + 20% of the server's time (180 / 5000 + 100 / 5000 = 5.6 % busy)
  near(r.clients.c.readMs, 10 + 0.2 * (20 / (1 - 0.056)), 0.05)
})

// Intent: past 100 % a part is overloaded, has no latency (its requests time out), and so does every client that reaches it
test('overload: status, null latency, an OVERLOADED error, and null latency for the client', () => {
  const r = run([['c', 'client', { rps: 10000, readRatio: 0.9 }], ['s', 'server', { instances: 1 }]], [['c', 's']])
  // 9000 reads and 1000 writes against 500 each: 18 + 2 = 20 x the limit
  assert.strictEqual(r.nodes.s.utilisation, 20)
  assert.strictEqual(r.nodes.s.status, 'overloaded')
  assert.strictEqual(r.nodes.s.latencyMs, null)
  assert.deepStrictEqual(r.clients.c, { readMs: null, writeMs: null })
  const over = find(r, 'OVERLOADED', 's')
  assert.strictEqual(over.severity, 'error')
  assert.match(over.message, /overloaded.*Raise its "Instances" setting/)
  // errors come before warnings
  assert.strictEqual(r.issues[0].code, 'OVERLOADED')
})

// Intent: the two thresholds, exactly: 70 % is hot, 69 % is fine, and the queueing factor stops at 10x
test('hot from 70 %, and latency is capped at 10x', () => {
  const at = (rps) => run([['c', 'client', { rps, readRatio: 1 }], ['s', 'server']], [['c', 's']])
  assert.strictEqual(at(690).nodes.s.status, 'ok')
  assert.strictEqual(find(at(690), 'HOT'), undefined)
  const hot = at(700)
  assert.strictEqual(hot.nodes.s.status, 'hot')
  near(hot.nodes.s.latencyMs, 20 / 0.3)
  assert.strictEqual(find(hot, 'HOT', 's').severity, 'warning')
  // 95 % busy: 1 / 0.05 = 20, capped at 10 -> 200 ms
  assert.strictEqual(at(950).nodes.s.latencyMs, 200)
  // exactly full is overloaded
  assert.strictEqual(at(1000).nodes.s.status, 'overloaded')
})

// Intent: autoscale grows the instances to stay under 60 % busy, never shrinks below the setting, and stops at the maximum
test('server autoscale', () => {
  const at = (rps, props) => run([['c', 'client', { rps, readRatio: 1 }], ['s', 'server', props]], [['c', 's']])
  // 900 reads / 500 / 0.6 = 3 instances, exactly (no phantom 4th from float noise)
  const grown = at(900, { instances: 1, autoscale: true })
  assert.strictEqual(grown.nodes.s.instances, 3)
  assert.strictEqual(grown.nodes.s.utilisation, 0.6)
  assert.strictEqual(grown.nodes.s.status, 'ok')
  // the same load without autoscale on one instance is overloaded
  assert.strictEqual(at(900, { instances: 1 }).nodes.s.status, 'overloaded')
  // never below what was set
  assert.strictEqual(at(10, { instances: 5, autoscale: true }).nodes.s.instances, 5)
  // capped at maxInstances, and then it can still be overloaded
  const capped = at(20000, { instances: 1, autoscale: true, maxInstances: 4 })
  assert.strictEqual(capped.nodes.s.instances, 4)
  assert.strictEqual(capped.nodes.s.status, 'overloaded')
  // an autoscaling server is not a single point of failure even when it starts at one
  assert.strictEqual(find(grown, 'SINGLE_POINT_OF_FAILURE'), undefined)
  assert.strictEqual(find(at(10, { instances: 1 }), 'SINGLE_POINT_OF_FAILURE', 's').severity, 'warning')
})

// Intent: reads and writes compete for the same instances, so busy is the SUM of their shares; the larger of the two would hide a part that is at its limit
test('utilisation sums the read and write shares, and autoscale uses the same figure', () => {
  const at = (rps, readRatio, props) => run([['c', 'client', { rps, readRatio }], ['s', 'server', props]], [['c', 's']])
  // 500 reads + 500 writes against 1000 + 1000: 0.5 + 0.5, so it is exactly full
  const full = at(1000, 0.5, { instances: 2 })
  assert.strictEqual(full.nodes.s.utilisation, 1)
  assert.strictEqual(full.nodes.s.status, 'overloaded')
  // 900 / 500 + 100 / 500 = 2 instances' worth of work; at 60 % busy that needs ceil(2 / 0.6) = 4
  const grown = at(1000, 0.9, { instances: 1, autoscale: true })
  assert.strictEqual(grown.nodes.s.instances, 4)
  assert.strictEqual(grown.nodes.s.utilisation, 0.5)
  // a managed part adds nothing: only the finite side counts (a data warehouse has both, an external service with no limit has none)
  assert.strictEqual(run([['c', 'client', { rps: 100 }], ['x', 'external-service']], [['c', 'x']]).nodes.x.utilisation, 0)
})

// Intent: the gateway admits only its rate limit, drops the rest in proportion (so the mix is kept), and says how much it dropped
test('API gateway rate limit drops the excess and raises RATE_LIMITED', () => {
  const r = run([['c', 'client', { rps: 1000, readRatio: 0.5 }], ['g', 'api-gateway', { rateLimit: 400 }], ['s', 'server', { instances: 10 }]], [['c', 'g'], ['g', 's']])
  // it receives 500 + 500, admits 40 % of that
  assert.deepStrictEqual([r.nodes.g.read, r.nodes.g.write], [500, 500])
  assert.deepStrictEqual([r.nodes.s.read, r.nodes.s.write], [200, 200])
  assert.deepStrictEqual(r.edges.map((e) => e.rps), [1000, 400])
  const dropped = find(r, 'RATE_LIMITED', 'g')
  assert.strictEqual(dropped.severity, 'warning')
  assert.match(dropped.message, /drops 600 of 1,000/)
  // under the limit it changes nothing, and 0 means off
  assert.strictEqual(find(run([['c', 'client', { rps: 300 }], ['g', 'api-gateway', { rateLimit: 400 }]], [['c', 'g']]), 'RATE_LIMITED'), undefined)
  assert.strictEqual(find(run([['c', 'client', { rps: 300 }], ['g', 'api-gateway']], [['c', 'g']]), 'RATE_LIMITED'), undefined)
})

// Intent: a queue's consumers share the messages, and when they cannot keep up the issue says how fast the backlog grows
test('queue: consumers split the messages, QUEUE_BACKLOG reports the growth, the client never waits on them', () => {
  const nodes = (workers) => [['c', 'client', { rps: 1000, readRatio: 0 }], ['s', 'server', { instances: 10 }], ['q', 'queue'], ['w1', 'worker', workers], ['w2', 'worker', workers]]
  const edges = [['c', 's'], ['s', 'q'], ['q', 'w1'], ['q', 'w2']]
  const fine = run(nodes({ instances: 10 }), edges)
  assert.deepStrictEqual([fine.nodes.w1.write, fine.nodes.w2.write], [500, 500])
  assert.deepStrictEqual(fine.edges.map((e) => e.rps), [1000, 1000, 500, 500])
  assert.strictEqual(find(fine, 'QUEUE_BACKLOG'), undefined)
  // 2 workers of 1 instance = 200 a second against 1000 arriving: the backlog grows by 800
  const slow = run(nodes({ instances: 1 }), edges)
  const backlog = find(slow, 'QUEUE_BACKLOG', 'q')
  assert.strictEqual(backlog.severity, 'warning')
  assert.match(backlog.message, /1,000 per second.*only 200.*grows by 800/)
  // the workers are over their limit, but the client's latency stops at the queue: server 20 + queue 5
  assert.strictEqual(slow.nodes.w1.status, 'overloaded')
  near(slow.clients.c.writeMs, 20 / (1 - 1000 / 5000) + 5, 0.02)
})

// Intent: a topic or stream gives every subscriber the whole message, unlike a queue which shares them
test('pubsub: every subscriber gets a full copy', () => {
  const r = run([['c', 'client', { rps: 100, readRatio: 0 }], ['t', 'pubsub'], ['w1', 'worker', { instances: 4 }], ['w2', 'worker', { instances: 4 }]], [['c', 't'], ['t', 'w1'], ['t', 'w2']])
  assert.deepStrictEqual([r.nodes.w1.write, r.nodes.w2.write], [100, 100])
  assert.deepStrictEqual(r.edges.map((e) => e.rps), [100, 100, 100])
  const q = run([['c', 'client', { rps: 100, readRatio: 0 }], ['t', 'queue'], ['w1', 'worker', { instances: 4 }], ['w2', 'worker', { instances: 4 }]], [['c', 't'], ['t', 'w1'], ['t', 'w2']])
  assert.deepStrictEqual([q.nodes.w1.write, q.nodes.w2.write], [50, 50])
})

// Intent: a cache or CDN with several targets splits what it forwards like a proxy; a copy to every target would multiply the misses
test('a cache or CDN with two targets gives each half of the misses and half of the writes', () => {
  const r = run(
    [['c', 'client', { rps: 1000, readRatio: 0.9 }], ['cdn', 'cdn'], ['a', 'server', { instances: 10 }], ['b', 'server', { instances: 10 }]],
    [['c', 'cdn'], ['cdn', 'a'], ['cdn', 'b']]
  )
  // 900 reads x 0.2 misses = 180 and 100 writes: 90 reads and 50 writes each, 140 on each arrow
  assert.deepStrictEqual([r.nodes.a.read, r.nodes.a.write], [90, 50])
  assert.deepStrictEqual([r.nodes.b.read, r.nodes.b.write], [90, 50])
  assert.deepStrictEqual(r.edges.map((e) => e.rps), [1000, 140, 140])
  const k = run([['c', 'client', { rps: 1000, readRatio: 0.5 }], ['s', 'server', { instances: 20 }], ['k', 'cache', { hitRatio: 0.5 }], ['x', 'external-service'], ['y', 'external-service']], [['c', 's'], ['s', 'k'], ['k', 'x'], ['k', 'y']])
  // the cache gets 500 reads and 500 writes; it sends 250 misses and 500 writes on, half to each
  assert.deepStrictEqual([k.nodes.x.read, k.nodes.x.write], [125, 250])
  // reads wait on an origin only on a miss, and the miss goes to one of the two: 10 + 2 x 0.1 x (20 / (1 - 0.028))
  near(r.clients.c.readMs, 10 + 2 * 0.1 * (20 / (1 - 0.028)), 0.02)
})

// Intent: a queue's consumers drain only with what they have left, so a busy consumer counts for less than an idle one
test('QUEUE_BACKLOG counts only the spare capacity of consumers that have other work', () => {
  // 400 writes a second go both straight to the worker (5 instances = 500) and into a queue that the same worker reads
  const r = run(
    [['c', 'client', { rps: 400, readRatio: 0 }], ['s', 'server', { instances: 10 }], ['q', 'queue'], ['w', 'worker', { instances: 5 }]],
    [['c', 's'], ['s', 'q'], ['s', 'w'], ['q', 'w']]
  )
  assert.strictEqual(r.nodes.w.utilisation, 1.6)
  // 400 direct = 0.8 busy, so only 0.2 x 500 = 100 is spare for the queue's 400
  const backlog = find(r, 'QUEUE_BACKLOG', 'q')
  assert.match(backlog.message, /400 per second.*only 100.*grows by 300/)
  // with no other work the same worker drains 500 and there is no backlog
  const alone = run([['c', 'client', { rps: 400, readRatio: 0 }], ['s', 'server', { instances: 10 }], ['q', 'queue'], ['w', 'worker', { instances: 5 }]], [['c', 's'], ['s', 'q'], ['q', 'w']])
  assert.strictEqual(find(alone, 'QUEUE_BACKLOG'), undefined)
  // a consumer that is already past its limit on other work has nothing to spare (never a negative drain)
  const full = run([['c', 'client', { rps: 600, readRatio: 0 }], ['s', 'server', { instances: 10 }], ['q', 'queue'], ['w', 'worker', { instances: 5 }]], [['c', 's'], ['s', 'q'], ['s', 'w'], ['q', 'w']])
  assert.match(find(full, 'QUEUE_BACKLOG', 'q').message, /only 0.*grows by 600/)
})

// Intent: a stream gives each partition to one consumer, so only the stream's share of a consumer's load is limited to the partitions
test('event stream: stream traffic uses at most `partitions` consumer instances, other traffic uses them all', () => {
  const stream = (partitions) => run([['c', 'client', { rps: 1000, readRatio: 0 }], ['e', 'event-stream', { partitions }], ['w', 'worker', { instances: 10 }]], [['c', 'e'], ['e', 'w']])
  const r = stream(2)
  // the 10 configured instances are reported; only 2 of them can take the stream's 1000 writes: 1000 / (2 x 100) = 5
  assert.strictEqual(r.nodes.w.instances, 10)
  assert.strictEqual(r.nodes.w.utilisation, 5)
  assert.strictEqual(r.nodes.w.capacity, 200)
  assert.strictEqual(r.nodes.w.status, 'overloaded')
  const info = find(r, 'CONSUMERS_CAPPED', 'w')
  assert.strictEqual(info.severity, 'info')
  assert.match(info.message, /10 instances.*only 2 partitions.*only 2 instances can work/)
  // enough partitions: all 10 instances work, and nothing is recorded
  const wide = stream(12)
  assert.strictEqual(wide.nodes.w.utilisation, 1)
  assert.strictEqual(find(wide, 'CONSUMERS_CAPPED'), undefined)
  // the stream's own intake is 10,000 a second per partition
  assert.strictEqual(r.nodes.e.capacity, 20000)
  // a plain queue has no such limit
  const q = run([['c', 'client', { rps: 1000, readRatio: 0 }], ['q', 'queue'], ['w', 'worker', { instances: 10 }]], [['c', 'q'], ['q', 'w']])
  assert.strictEqual(q.nodes.w.utilisation, 1)
  // a consumer that also gets a direct call: 500 writes from the stream (limited to 2 instances = 200) and 500 direct (all 10 = 1000)
  const mixed = run(
    [['c', 'client', { rps: 500, readRatio: 0 }], ['e', 'event-stream', { partitions: 2 }], ['s', 'server', { instances: 10 }], ['w', 'worker', { instances: 10 }]],
    [['c', 'e'], ['c', 's'], ['e', 'w'], ['s', 'w']]
  )
  assert.deepStrictEqual([mixed.nodes.w.read, mixed.nodes.w.write], [0, 1000])
  assert.strictEqual(mixed.nodes.w.utilisation, 500 / 200 + 500 / 1000)
})

// Intent: the limit belongs to compute parts counted in instances; a store, a cache or another stream behind a stream is never limited by its partitions
test('stream partitions never limit a store, a cache or another stream', () => {
  const behind = (component, props) => run([['c', 'client', { rps: 1000, readRatio: 0 }], ['e', 'event-stream', { partitions: 1 }], ['x', component, props]], [['c', 'e'], ['e', 'x']])
  // 1000 writes against a database of 4 shards = 4000: the single partition changes nothing
  assert.strictEqual(behind('sql-database', { shards: 4 }).nodes.x.utilisation, 0.25)
  assert.strictEqual(behind('cache', { nodes: 4 }).nodes.x.utilisation, 0.005)
  assert.strictEqual(behind('document-database', { shards: 2 }).nodes.x.utilisation, 0.167)
  assert.strictEqual(behind('event-stream', { partitions: 4 }).nodes.x.utilisation, 0.025)
  for (const component of ['sql-database', 'cache', 'event-stream']) assert.strictEqual(find(behind(component), 'CONSUMERS_CAPPED'), undefined, component)
})

// Intent: a part nobody calls sends nothing, so what it points at is not reached either, and raises no traffic issues of its own
test('an orphan part does not make its targets reachable', () => {
  const r = run(
    [['c', 'client', { rps: 10 }], ['a', 'server'], ['db', 'sql-database', { replicas: 1 }], ['b', 'server', { instances: 1 }], ['kv', 'key-value-store']],
    [['c', 'a'], ['a', 'db'], ['b', 'kv']]
  )
  assert.deepStrictEqual(r.issues.filter((i) => i.code === 'UNREACHABLE').map((i) => i.node), ['b', 'kv'])
  // nothing else is said about them: no single point of failure on the orphan server, and the orphan sends no traffic
  assert.deepStrictEqual(r.issues.map((i) => i.node), ['b', 'kv'])
  assert.deepStrictEqual([r.nodes.kv.read, r.nodes.kv.write], [0, 0])
  assert.strictEqual(r.edges[2].rps, 0)
})

// Intent: a pipeline moves what it receives onward (like a stream) and is asynchronous: the request has already been answered
test('data pipeline: delivers every event to its targets, is not a live path, and has its own capacity', () => {
  const r = run(
    [['c', 'client', { rps: 100, readRatio: 0 }], ['s', 'server', { instances: 4 }], ['e', 'event-stream'], ['p', 'data-pipeline'], ['dw', 'data-warehouse']],
    [['c', 's'], ['s', 'e'], ['e', 'p'], ['p', 'dw']]
  )
  assert.deepStrictEqual([r.nodes.p.read, r.nodes.p.write], [0, 100])
  assert.deepStrictEqual([r.nodes.dw.read, r.nodes.dw.write], [0, 100])
  assert.deepStrictEqual(r.edges.map((e) => e.rps), [100, 100, 100, 100])
  assert.deepStrictEqual(r.issues, [])
  // 10,000 events a second by default; a smaller throughput setting is its capacity
  assert.strictEqual(r.nodes.p.utilisation, 0.01)
  assert.strictEqual(run([['c', 'client', { rps: 100, readRatio: 0 }], ['p', 'data-pipeline', { throughput: 50 }], ['dw', 'data-warehouse']], [['c', 'p'], ['p', 'dw']]).nodes.p.status, 'overloaded')
  // every target gets a full copy, and the client's latency stops at the pipeline
  const two = run([['c', 'client', { rps: 10, readRatio: 0 }], ['p', 'data-pipeline'], ['a', 'data-warehouse'], ['b', 'search-engine']], [['c', 'p'], ['p', 'a'], ['p', 'b']])
  assert.deepStrictEqual([two.nodes.a.write, two.nodes.b.write], [10, 10])
  assert.strictEqual(two.clients.c.writeMs, 0)
  // a pipeline with nothing after it goes nowhere, and is said so
  assert.ok(find(run([['c', 'client', { rps: 10 }], ['p', 'data-pipeline']], [['c', 'p']]), 'NO_CONSUMER', 'p'))
})

// Intent: a loop through an asynchronous hop is a normal design (a worker calling back into the API): information, not an error, and its traffic is not lost
test('a loop through a queue, stream, topic or pipeline is ASYNC_LOOP info and its traffic is added back once', () => {
  const loop = (component) => run(
    [['c', 'client', { rps: 100, readRatio: 0 }], ['api', 'server', { instances: 10 }], ['x', component], ['w', 'worker', { instances: 10 }]],
    [['c', 'api'], ['api', 'x'], ['x', 'w'], ['w', 'api']]
  )
  for (const component of ['queue', 'event-stream', 'pubsub', 'data-pipeline']) {
    const r = loop(component)
    const info = find(r, 'ASYNC_LOOP')
    assert.strictEqual(info.severity, 'info', component)
    assert.deepStrictEqual(info.edge, { from: 'w', to: 'api' })
    assert.strictEqual(find(r, 'CYCLE'), undefined, component)
    // neutral wording: no error advice and no "put a queue" suggestion
    assert.doesNotMatch(info.message, /Delete|put a queue/, component)
    assert.match(info.message, /once/)
  }
  const r = loop('queue')
  // the worker's 100 writes a second go back to the API once: the API sees 100 + 100, and what follows sees the 200; the cut arrow shows the 100 it carried
  assert.deepStrictEqual([r.nodes.api.read, r.nodes.api.write], [0, 200])
  assert.deepStrictEqual([r.nodes.w.read, r.nodes.w.write], [0, 200])
  assert.deepStrictEqual(r.edges.map((e) => e.rps), [100, 200, 200, 100])
  // a loop whose only async part is the arrow's own target counts too
  const back = run([['c', 'client', { rps: 10, readRatio: 0 }], ['q', 'queue'], ['w', 'worker', { instances: 4 }]], [['c', 'q'], ['q', 'w'], ['w', 'q']])
  assert.ok(find(back, 'ASYNC_LOOP'))
  assert.strictEqual(find(back, 'CYCLE'), undefined)
  // a loop of live calls only is still an error, and it still says to use a queue
  const live = run([['c', 'client', { rps: 10 }], ['a', 'server', { instances: 4 }], ['b', 'server', { instances: 4 }]], [['c', 'a'], ['a', 'b'], ['b', 'a']])
  assert.strictEqual(find(live, 'CYCLE').severity, 'error')
  assert.match(find(live, 'CYCLE').message, /put a queue in the loop/)
  assert.strictEqual(find(live, 'ASYNC_LOOP'), undefined)
  assert.strictEqual(live.edges[2].rps, 0)
})

// Intent: whether a loop is live must not depend on the order the walk reached its parts (the bug it guards: s3 was first reached through the
// queue, so s1 -> s3 became a forward edge, and the back edge s3 -> s1 had the queue on its tree path and was wrongly called ASYNC_LOOP)
test('a loop of live calls is CYCLE even when the walk first reached its target through a queue', () => {
  const nodes = [['c', 'client', { rps: 100, readRatio: 0 }], ['s1', 'server', { instances: 10 }], ['q', 'queue'], ['s3', 'server', { instances: 10 }]]
  const r = run(nodes, [['c', 's1'], ['s1', 'q'], ['q', 's3'], ['s1', 's3'], ['s3', 's1']])
  const cycle = find(r, 'CYCLE')
  assert.strictEqual(cycle.severity, 'error')
  // the arrow that closes the live loop s1 <-> s3 is the one named, whichever of the two the walk cut
  assert.ok(['s1', 's3'].includes(cycle.edge.from) && ['s1', 's3'].includes(cycle.edge.to) && cycle.edge.from !== cycle.edge.to)
  // the run has to inject no loop traffic: s1 receives only what the client sends
  assert.strictEqual(find(r, 'ASYNC_LOOP'), undefined)
  assert.deepStrictEqual([r.nodes.s1.read, r.nodes.s1.write], [0, 100])
  // the same input always names the same arrow
  assert.deepStrictEqual(run(nodes, [['c', 's1'], ['s1', 'q'], ['q', 's3'], ['s1', 's3'], ['s3', 's1']]).issues, r.issues)
  // the mirror: without the live arrow s1 -> s3 the only loop goes through the queue, so it is still a normal async loop
  const viaQueue = run(nodes, [['c', 's1'], ['s1', 'q'], ['q', 's3'], ['s3', 's1']])
  assert.deepStrictEqual(viaQueue.issues.find((i) => i.code === 'ASYNC_LOOP').edge, { from: 's3', to: 's1' })
  assert.strictEqual(find(viaQueue, 'CYCLE'), undefined)
})

// Intent: a cut loop arrow shows exactly what is injected at its target, even when it leaves a re-weighted queue (the bug it guards: the cut arrow
// kept the even split's amount, or a later pass refreshed it, so the arrow and the target's load disagreed)
// CHANGED from the earlier expectation (q -> api = 1710, so the queue's arrows summed to what it admitted): a cut arrow now shows the amount that
// was added back once (900), not the share of the queue's final admitted load; the loop is counted once and not followed to a fixed point, so
// the 900 the api then sends back into the queue is not sent round again, and the queue's arrows (190 + 900) no longer sum to the 1900 it admits
test('a re-weighted queue with a cut loop arrow: the arrow shows what is injected at its target', () => {
  const r = run(
    [['c', 'client', { rps: 1000, readRatio: 0 }], ['c2', 'client', { rps: 1500, readRatio: 0 }], ['api', 'server', { instances: 10 }], ['q', 'queue'], ['w', 'worker', { instances: 20 }]],
    [['c', 'api'], ['api', 'q'], ['q', 'w'], ['q', 'api'], ['c2', 'w']]
  )
  const rps = (from, to) => r.edges.find((e) => e.from === from && e.to === to).rps
  // pass 1 splits the queue's 1000 evenly, but w already carries 1500 of its 2000 from c2, so the weights become 10 : 90 (w : api); the cut arrow
  // is recorded with that final share (900) and added back once, so the api sees 1000 + 900 and the queue admits 1900, split 190 : 1710
  assert.strictEqual(r.nodes.q.write, 1900)
  assert.strictEqual(rps('q', 'w'), 190)
  assert.strictEqual(rps('q', 'api'), 900)
  assert.strictEqual(r.nodes.api.write - 1000, rps('q', 'api'))
  near(rps('api', 'q'), r.nodes.q.write)
  for (const e of r.edges) assert.ok(e.rps >= 0)
  // the busy worker (1500 of its 2000 from the other client) is given the smaller share of the queue's traffic, the idle api the bigger one
  assert.strictEqual(r.nodes.w.write - 1500, 190)
})

// Intent: a cut loop arrow DOWNSTREAM of a re-weighted queue is recorded with the final shares, so its rps, the target's extra load and the
// consumer's displayed share all agree (the bug it guards: pass 1's even split, 500, was injected while the node showed the re-weighted share)
test('a cut loop arrow downstream of a re-weighted queue: shown rps = injected load, and the consumer shows the re-weighted share', () => {
  const r = run(
    [['c', 'client', { rps: 1000, readRatio: 0 }], ['c2', 'client', { rps: 1500, readRatio: 0 }], ['api', 'server', { instances: 10 }], ['q', 'queue'],
      ['a', 'worker', { instances: 20 }], ['b', 'worker', { instances: 20 }]],
    [['c', 'api'], ['api', 'q'], ['q', 'a'], ['q', 'b'], ['c2', 'a'], ['b', 'api']]
  )
  const rps = (from, to) => r.edges.find((e) => e.from === from && e.to === to).rps
  assert.ok(find(r, 'ASYNC_LOOP'))
  // pass 1: a (1500 from c2 already) has 500 spare, b has 2000, so the final weights are 20 : 80 and b hands 800 (not the even split's 500) back
  assert.strictEqual(rps('b', 'api'), 800)
  // the api gets exactly that extra load on top of the client's 1000, the queue then admits 1800 and splits it 20 : 80
  assert.strictEqual(r.nodes.api.write - 1000, rps('b', 'api'))
  assert.strictEqual(r.nodes.q.write, 1800)
  assert.strictEqual(rps('q', 'a'), 360)
  assert.strictEqual(rps('q', 'b'), 1440)
  assert.strictEqual(r.nodes.b.write, 1440)
})

// Intent: a loop closed through a store's change-data arrow is as asynchronous as one through a queue, so it is ASYNC_LOOP info, not a CYCLE
// (the bug it guards: the rest of the engine treats a store's outbound arrows as asynchronous, but the loop check did not, and dropped the arrow)
test('a loop through a database change arrow is ASYNC_LOOP info and its writes are added back once', () => {
  const r = run(
    [['c', 'client', { rps: 100, readRatio: 0 }], ['api', 'server', { instances: 10 }], ['db', 'sql-database'], ['w', 'worker', { instances: 10 }]],
    [['c', 'api'], ['api', 'db'], ['db', 'w'], ['w', 'api']]
  )
  const info = find(r, 'ASYNC_LOOP')
  assert.strictEqual(info.severity, 'info')
  assert.deepStrictEqual(info.edge, { from: 'w', to: 'api' })
  assert.strictEqual(find(r, 'CYCLE'), undefined)
  // the worker's 100 change events a second go back to the api once: the api sees 100 + 100, the database and the worker the 200 that follows
  assert.deepStrictEqual([r.nodes.api.read, r.nodes.api.write], [0, 200])
  assert.strictEqual(r.nodes.db.write, 200)
  assert.strictEqual(r.nodes.w.write, 200)
  assert.deepStrictEqual(r.edges.map((e) => e.rps), [100, 200, 200, 100])
})

// Intent: autoscale cannot help the stream's share of a consumer's load beyond the partitions, and the answer says so
test('autoscale and stream partitions: instances for the stream share stop at the partitions, and the advice names the stream', () => {
  // 200 writes from a stream of 2 partitions + 1000 direct: 2.4 instances' worth of work; the stream's 0.4 only ever uses 2 instances,
  // so n = 5 is the first count where 1 / 5 x 2 + 0.4 / 2 = 0.6
  const mixed = run(
    [['c1', 'client', { rps: 200, readRatio: 0 }], ['c2', 'client', { rps: 1000, readRatio: 0 }], ['e', 'event-stream', { partitions: 2 }], ['s', 'server', { instances: 1, autoscale: true }]],
    [['c1', 'e'], ['e', 's'], ['c2', 's']]
  )
  assert.strictEqual(mixed.nodes.s.instances, 5)
  assert.strictEqual(mixed.nodes.s.streamInstances, 2)
  assert.strictEqual(mixed.nodes.s.utilisation, 0.6)
  assert.strictEqual(mixed.nodes.s.status, 'ok')
  // a stream that alone is over the target cannot be helped by instances: the maximum is used, the part is overloaded, and the advice is partitions
  const stream = run([['c', 'client', { rps: 1000, readRatio: 0 }], ['e', 'event-stream', { partitions: 2 }], ['s', 'server', { instances: 1, autoscale: true }]], [['c', 'e'], ['e', 's']])
  assert.strictEqual(stream.nodes.s.instances, 10)
  assert.strictEqual(stream.nodes.s.streamInstances, 2)
  assert.strictEqual(stream.nodes.s.status, 'overloaded')
  assert.match(find(stream, 'OVERLOADED', 's').message, /add partitions to the stream/)
  // not limited by the partitions: no streamInstances, and the advice is instances
  const free = run([['c', 'client', { rps: 1000, readRatio: 0 }], ['e', 'event-stream', { partitions: 20 }], ['s', 'server', { instances: 1, autoscale: true }]], [['c', 'e'], ['e', 's']])
  assert.strictEqual(free.nodes.s.instances, 4)
  assert.strictEqual('streamInstances' in free.nodes.s, false)
  // overloaded by the direct load (the bigger share), the advice is the ordinary one
  const direct = run(
    [['c1', 'client', { rps: 10, readRatio: 0 }], ['c2', 'client', { rps: 20000, readRatio: 0 }], ['e', 'event-stream', { partitions: 2 }], ['s', 'server', { instances: 3 }]],
    [['c1', 'e'], ['e', 's'], ['c2', 's']]
  )
  assert.match(find(direct, 'OVERLOADED', 's').message, /Raise its "Instances" setting/)
})

// Intent: consumers pull from a queue, so a busy one takes fewer messages: a consumer is overloaded only if the queue as a whole cannot keep up
test('queue consumers share in proportion to what they have to spare', () => {
  const at = (rps, workers) => run(
    [['c', 'client', { rps, readRatio: 0 }], ['s', 'server', { instances: 20 }], ['q', 'queue'], ['w1', 'worker', workers[0]], ['w2', 'worker', workers[1]]],
    [['c', 's'], ['s', 'q'], ['s', 'w1'], ['q', 'w1'], ['q', 'w2']]
  )
  // 400 a second go straight to w1 (5 instances = 500, 0.8 busy) and into the queue; w1 has 100 to spare and w2 (500) all of it:
  // the queue's 400 split 100 : 500, so w1 gets 66.67 and w2 333.33, and neither is overloaded
  const r = at(400, [{ instances: 5 }, { instances: 5 }])
  assert.deepStrictEqual([r.nodes.w1.write, r.nodes.w2.write], [466.67, 333.33])
  assert.strictEqual(r.nodes.w1.utilisation, 0.933)
  assert.strictEqual(r.nodes.w2.utilisation, 0.667)
  assert.strictEqual(find(r, 'OVERLOADED'), undefined)
  assert.strictEqual(find(r, 'QUEUE_BACKLOG'), undefined)
  // 700 a second: w1 is already past its limit with its own 700, so it takes nothing from the queue, w2 takes all 700 and the queue as a whole
  // is short by 200 (500 to spare against 700 arriving)
  const over = at(700, [{ instances: 5 }, { instances: 5 }])
  assert.deepStrictEqual([over.edges[3].rps, over.edges[4].rps], [0, 700])
  assert.match(find(over, 'QUEUE_BACKLOG', 'q').message, /700 per second.*only 500.*grows by 200/)
  assert.strictEqual(find(over, 'UNREACHABLE'), undefined)
  // nothing to spare anywhere: the split is even
  const none = run(
    [['c', 'client', { rps: 700, readRatio: 0 }], ['s', 'server', { instances: 20 }], ['q', 'queue'], ['w1', 'worker', { instances: 5 }], ['w2', 'worker', { instances: 5 }]],
    [['c', 's'], ['s', 'q'], ['s', 'w1'], ['s', 'w2'], ['q', 'w1'], ['q', 'w2']]
  )
  assert.deepStrictEqual([none.edges[4].rps, none.edges[5].rps], [350, 350])
  assert.match(find(none, 'QUEUE_BACKLOG', 'q').message, /only 0.*grows by 700/)
  // a pubsub with the same wiring stays a full copy to each
  const topic = run([['c', 'client', { rps: 400, readRatio: 0 }], ['t', 'pubsub'], ['w1', 'worker', { instances: 5 }], ['w2', 'worker', { instances: 5 }]], [['c', 't'], ['t', 'w1'], ['t', 'w2']])
  assert.deepStrictEqual([topic.nodes.w1.write, topic.nodes.w2.write], [400, 400])
})

// Intent: an arrow out of a store is change data capture: it carries what was written and never what was read
test('CDC: an arrow out of a store carries only its writes', () => {
  const r = run(
    [['c', 'client', { rps: 1000, readRatio: 0.5 }], ['s', 'server', { instances: 10 }], ['db', 'sql-database', { shards: 2 }], ['q', 'queue'], ['w', 'worker', { instances: 10 }]],
    [['c', 's'], ['s', 'db'], ['db', 'q'], ['q', 'w']]
  )
  assert.deepStrictEqual([r.nodes.db.read, r.nodes.db.write], [500, 500])
  assert.deepStrictEqual([r.nodes.q.read, r.nodes.q.write], [0, 500])
  assert.deepStrictEqual(r.edges.map((e) => e.rps), [1000, 1000, 500, 500])
  // a pipeline fed by the change arrow has its own events-per-second capacity
  const slow = run([['c', 'client', { rps: 1000, readRatio: 0 }], ['s', 'server', { instances: 10 }], ['db', 'sql-database', { shards: 2 }], ['p', 'data-pipeline', { throughput: 100 }]], [['c', 's'], ['s', 'db'], ['db', 'p']])
  assert.strictEqual(slow.nodes.p.utilisation, 10)
  assert.strictEqual(slow.nodes.p.status, 'overloaded')
})

// Intent: a loop cannot be simulated, so the arrow that closes it is named, ignored, and the rest still runs
test('a cycle is cut at the arrow that closes it, and reported', () => {
  const r = run([['c', 'client', { rps: 1000 }], ['a', 'server', { instances: 10 }], ['b', 'server', { instances: 10 }]], [['c', 'a'], ['a', 'b'], ['b', 'a']])
  const cycle = find(r, 'CYCLE')
  assert.strictEqual(cycle.severity, 'error')
  assert.deepStrictEqual(cycle.edge, { from: 'b', to: 'a' })
  assert.match(cycle.message, /closes a loop/)
  // the cut arrow carries nothing, so nothing is counted twice
  assert.deepStrictEqual(r.edges.map((e) => e.rps), [1000, 1000, 0])
  assert.strictEqual(r.nodes.a.read + r.nodes.a.write, 1000)
  // a cycle with no client in it at all is cut too, and every part still gets an answer
  const lone = run([['a', 'server'], ['b', 'server']], [['a', 'b'], ['b', 'a']])
  assert.strictEqual(lone.issues.filter((i) => i.code === 'CYCLE').length, 1)
})

// Intent: a part nothing sends traffic to is flagged, but only when there is a client; and an empty design has no client at all
test('UNREACHABLE, and NO_CLIENT without repeating it on every part', () => {
  const r = run([['c', 'client'], ['s', 'server'], ['db', 'sql-database', { replicas: 1 }], ['lonely', 'queue']], [['c', 's']])
  assert.deepStrictEqual(r.issues.filter((i) => i.code === 'UNREACHABLE').map((i) => i.node), ['db', 'lonely'])
  assert.match(find(r, 'UNREACHABLE', 'db').message, /Nothing sends traffic to SQL database/)
  assert.strictEqual(find(r, 'NO_CLIENT'), undefined)
  // a part reached only through an arrow that was cut is not reached
  const cut = run([['c', 'client'], ['a', 'server', { instances: 3 }], ['b', 'server', { instances: 3 }]], [['c', 'a'], ['a', 'b'], ['b', 'a']])
  assert.strictEqual(find(cut, 'UNREACHABLE'), undefined)

  const empty = simulate({ v: 1, nodes: [], groups: [], edges: [] }, LOOKUP)
  // the result maps have no prototype (see the __proto__ test), so they are spread to plain objects to compare
  assert.deepStrictEqual({ ...empty.nodes }, {})
  assert.deepStrictEqual(empty.edges, [])
  assert.deepStrictEqual({ ...empty.clients }, {})
  assert.deepStrictEqual(empty.issues.map((i) => [i.severity, i.code, i.node]), [['error', 'NO_CLIENT', null]])
  // no client, but parts: one NO_CLIENT, not an UNREACHABLE per part
  const noClient = run([['s', 'server'], ['db', 'sql-database', { replicas: 1 }]], [['s', 'db']])
  assert.deepStrictEqual(codes(noClient), ['NO_CLIENT'])
})

// Intent: a client talking straight to a database or cache is the classic mistake; object storage is the one store clients may use
test('DIRECT_DATABASE_ACCESS: client to a store or cache, but not object storage', () => {
  const db = run([['c', 'client', { rps: 10 }], ['db', 'sql-database', { replicas: 1 }]], [['c', 'db']])
  const issue = find(db, 'DIRECT_DATABASE_ACCESS')
  assert.strictEqual(issue.severity, 'warning')
  assert.strictEqual(issue.node, 'db')
  assert.deepStrictEqual(issue.edge, { from: 'c', to: 'db' })
  assert.ok(find(run([['c', 'client', { rps: 10 }], ['k', 'cache']], [['c', 'k']]), 'DIRECT_DATABASE_ACCESS'))
  assert.strictEqual(find(run([['c', 'client', { rps: 10 }], ['o', 'object-storage']], [['c', 'o']]), 'DIRECT_DATABASE_ACCESS'), undefined)
  // through a server it is fine
  assert.strictEqual(find(run([['c', 'client', { rps: 10 }], ['s', 'server'], ['db', 'sql-database', { replicas: 1 }]], [['c', 's'], ['s', 'db']]), 'DIRECT_DATABASE_ACCESS'), undefined)
  // a scheduler is not a client: a job reading a database directly is normal
  assert.strictEqual(find(run([['j', 'scheduler'], ['db', 'sql-database', { replicas: 1 }]], [['j', 'db']]), 'DIRECT_DATABASE_ACCESS'), undefined)
})

// Intent: a client only starts requests, so an arrow into one is an error, and it must not also be reported as a loop or carry traffic
test('ARROW_INTO_CLIENT is an error, and the arrow is ignored', () => {
  const r = run([['c', 'client', { rps: 100 }], ['s', 'server']], [['c', 's'], ['s', 'c']])
  const issue = find(r, 'ARROW_INTO_CLIENT')
  assert.strictEqual(issue.severity, 'error')
  assert.strictEqual(issue.node, 'c')
  assert.deepStrictEqual(issue.edge, { from: 's', to: 'c' })
  assert.strictEqual(find(r, 'CYCLE'), undefined)
  assert.deepStrictEqual(r.edges.map((e) => e.rps), [100, 0])
  assert.strictEqual(r.nodes.c.read + r.nodes.c.write, 100)
})

// Intent: a warehouse is for slow reports; answering a live request is the mistake, but being fed through a queue or a change arrow is not
test('ANALYTICS_IN_REQUEST_PATH only for a synchronous path from a client', () => {
  const live = run([['c', 'client', { rps: 10, readRatio: 1 }], ['s', 'server'], ['dw', 'data-warehouse']], [['c', 's'], ['s', 'dw']])
  assert.strictEqual(find(live, 'ANALYTICS_IN_REQUEST_PATH', 'dw').severity, 'warning')
  // behind a queue the request is already answered
  const queued = run([['c', 'client', { rps: 10, readRatio: 1 }], ['s', 'server'], ['q', 'queue'], ['w', 'worker'], ['dw', 'data-warehouse']], [['c', 's'], ['s', 'q'], ['q', 'w'], ['w', 'dw']])
  assert.strictEqual(find(queued, 'ANALYTICS_IN_REQUEST_PATH'), undefined)
  // fed by a database's change arrow: asynchronous, and it only carries writes anyway
  const cdc = run([['c', 'client', { rps: 10 }], ['s', 'server'], ['db', 'sql-database', { replicas: 1 }], ['dw', 'data-warehouse']], [['c', 's'], ['s', 'db'], ['db', 'dw']])
  assert.strictEqual(find(cdc, 'ANALYTICS_IN_REQUEST_PATH'), undefined)
  // a stream is the same as a queue
  const streamed = run([['c', 'client', { rps: 10, readRatio: 1 }], ['e', 'event-stream'], ['w', 'worker'], ['dw', 'data-warehouse']], [['c', 'e'], ['e', 'w'], ['w', 'dw']])
  assert.strictEqual(find(streamed, 'ANALYTICS_IN_REQUEST_PATH'), undefined)
})

// Intent: fetching a secret on every request is slow and a rate-limit risk; a handful of lookups is fine
test('SECRETS_PER_REQUEST above 10 requests a second', () => {
  const at = (rps) => run([['c', 'client', { rps }], ['s', 'server', { instances: 4 }], ['k', 'secrets']], [['c', 's'], ['s', 'k']])
  assert.strictEqual(find(at(10), 'SECRETS_PER_REQUEST'), undefined)
  const issue = find(at(11), 'SECRETS_PER_REQUEST', 'k')
  assert.strictEqual(issue.severity, 'warning')
  assert.match(issue.message, /11 times a second/)
})

// Intent: a queue nobody reads, and a topic nobody subscribes to, lose every message
test('NO_CONSUMER for a queue, a stream and a topic with no arrow out', () => {
  for (const component of ['queue', 'event-stream', 'pubsub']) {
    const r = run([['c', 'client', { rps: 10 }], ['s', 'server'], ['x', component]], [['c', 's'], ['s', 'x']])
    assert.strictEqual(find(r, 'NO_CONSUMER', 'x').severity, 'warning', component)
  }
  assert.strictEqual(find(run([['c', 'client'], ['q', 'queue'], ['w', 'worker', { instances: 9 }]], [['c', 'q'], ['q', 'w']]), 'NO_CONSUMER'), undefined)
})

// Intent: the function's capacity is concurrency x 1000 / latency (Little's law), 20,000 a second at the default 1,000 and 50 ms
test('function capacity is maxConcurrency x 1000 / latency', () => {
  const at = (props) => run([['c', 'client', { rps: 1000, readRatio: 1 }], ['f', 'function', props]], [['c', 'f']])
  // 1000 x 1000 / 50 = 20,000: 1000 / 20,000 busy
  assert.strictEqual(at().nodes.f.utilisation, 0.05)
  assert.strictEqual(at().nodes.f.capacity, 20000)
  // 100 x 1000 / 50 = 2,000: half busy
  const small = at({ maxConcurrency: 100 })
  assert.strictEqual(small.nodes.f.utilisation, 0.5)
  assert.strictEqual(small.nodes.f.capacity, 2000)
  assert.strictEqual(small.nodes.f.instances, null)
  assert.strictEqual(at({ maxConcurrency: 40 }).nodes.f.status, 'overloaded')
})

// Intent: replicas add read capacity and nothing else, and only when reading from them is on
test('read replicas add read capacity only when readFromReplicas is true; shards multiply both', () => {
  const at = (props) => run([['c', 'client', { rps: 6000, readRatio: 1 }], ['s', 'server', { instances: 20 }], ['db', 'sql-database', props]], [['c', 's'], ['s', 'db']])
  // 5000 reads a second per node: 6000 is over it
  assert.strictEqual(at({}).nodes.db.utilisation, 1.2)
  // one replica: 10,000 of reads
  assert.strictEqual(at({ replicas: 1 }).nodes.db.utilisation, 0.6)
  assert.strictEqual(at({ replicas: 1 }).nodes.db.capacity, 10000)
  // switched off: back to 5000
  assert.strictEqual(at({ replicas: 1, readFromReplicas: false }).nodes.db.utilisation, 1.2)
  // writes never gain from a replica: 1500 writes against 1000 stays over the limit
  const writes = run([['c', 'client', { rps: 1500, readRatio: 0 }], ['s', 'server', { instances: 20 }], ['db', 'sql-database', { replicas: 5 }]], [['c', 's'], ['s', 'db']])
  assert.strictEqual(writes.nodes.db.utilisation, 1.5)
  // shards multiply both: 2 x 5000 reads
  assert.strictEqual(at({ shards: 2 }).nodes.db.utilisation, 0.6)
  assert.strictEqual(run([['c', 'client', { rps: 1500, readRatio: 0 }], ['s', 'server', { instances: 20 }], ['db', 'sql-database', { shards: 2 }]], [['c', 's'], ['s', 'db']]).nodes.db.utilisation, 0.75)
  // document database: replicas only help reads when readFromReplicas is on (it is off by default); graph: always
  const doc = (props) => run([['c', 'client', { rps: 30000, readRatio: 1 }], ['s', 'server', { instances: 100 }], ['d', 'document-database', props]], [['c', 's'], ['s', 'd']])
  assert.strictEqual(doc({}).nodes.d.utilisation, 3)
  assert.strictEqual(doc({ readFromReplicas: true }).nodes.d.utilisation, 1)
  const graph = run([['c', 'client', { rps: 2000, readRatio: 1 }], ['s', 'server', { instances: 20 }], ['g', 'graph-database', { replicas: 3 }]], [['c', 's'], ['s', 'g']])
  assert.strictEqual(graph.nodes.g.utilisation, 0.25)
})

// Intent: each single point of failure the contract names, and the managed parts that never raise it
test('SINGLE_POINT_OF_FAILURE: one-instance servers, replica-less databases, small wide-column clusters', () => {
  const spof = (component, props) => {
    const r = run([['c', 'client', { rps: 1 }], ['s', 'server', { instances: 2 }], ['x', component, props]], [['c', 's'], ['s', 'x']])
    return find(r, 'SINGLE_POINT_OF_FAILURE', 'x') !== undefined
  }
  assert.strictEqual(spof('server', { instances: 1 }), true)
  assert.strictEqual(spof('server', { instances: 2 }), false)
  assert.strictEqual(spof('sql-database', {}), true)
  assert.strictEqual(spof('sql-database', { replicas: 1 }), false)
  assert.strictEqual(spof('document-database', { replicas: 0 }), true)
  assert.strictEqual(spof('document-database', {}), false)
  assert.strictEqual(spof('graph-database', {}), true)
  assert.strictEqual(spof('wide-column-database', { nodes: 2 }), true)
  assert.strictEqual(spof('wide-column-database', {}), false)
  // managed with its own replication, or no capacity of its own
  assert.strictEqual(spof('key-value-store', {}), false)
  assert.strictEqual(spof('object-storage', {}), false)
  assert.strictEqual(spof('function', {}), false)
  assert.strictEqual(spof('load-balancer', {}), false)
  // a part nobody calls is UNREACHABLE, not a single point of failure
  const idle = run([['c', 'client'], ['s', 'server', { instances: 1 }]], [])
  assert.strictEqual(find(idle, 'SINGLE_POINT_OF_FAILURE'), undefined)
})

// Intent: a client that calls two things waits for both, and a third party's response time is its own setting
test('client latency adds up the parts it calls; an external service uses its own latency', () => {
  const r = run([['c', 'client', { rps: 1, readRatio: 1 }], ['a', 'server', { instances: 10 }], ['x', 'external-service', { latencyMs: 300 }]], [['c', 'a'], ['c', 'x']])
  near(r.clients.c.readMs, 20 + 300, 0.05)
  assert.strictEqual(r.nodes.x.latencyMs, 300)
  // the third party's rate limit is its capacity; 0 means none
  assert.strictEqual(r.nodes.x.capacity, null)
  const limited = run([['c', 'client', { rps: 200, readRatio: 1 }], ['x', 'external-service', { rateLimit: 100 }]], [['c', 'x']])
  assert.strictEqual(limited.nodes.x.utilisation, 2)
  assert.strictEqual(limited.nodes.x.status, 'overloaded')
  // a client with nothing to call has no latency at all, and is not an error
  assert.deepStrictEqual({ ...run([['c', 'client']], []).clients.c }, { readMs: 0, writeMs: 0 })
})

// Intent: a scheduler is a source of writes only, and is not a client
test('a scheduler emits jobsPerMinute / 60 writes a second and has no client entry', () => {
  const r = run([['j', 'scheduler', { jobsPerMinute: 600 }], ['w', 'worker', { instances: 2 }]], [['j', 'w']])
  assert.deepStrictEqual([r.nodes.j.read, r.nodes.j.write], [0, 10])
  assert.deepStrictEqual([r.nodes.w.read, r.nodes.w.write], [0, 10])
  assert.deepStrictEqual(Object.keys(r.clients), [])
  assert.strictEqual(find(r, 'NO_CLIENT'), undefined)
})

// Intent: issues come worst first, in node order, and one broken design cannot flood the page
test('issues are sorted by severity then node order, and capped at 100', () => {
  const r = run([['w1', 'server'], ['c', 'client', { rps: 10000 }], ['s', 'server', { instances: 1 }], ['w2', 'server']], [['c', 's']])
  assert.deepStrictEqual(r.issues.map((i) => [i.severity, i.code, i.node]), [
    ['error', 'OVERLOADED', 's'],
    ['warning', 'UNREACHABLE', 'w1'],
    ['warning', 'SINGLE_POINT_OF_FAILURE', 's'],
    ['warning', 'UNREACHABLE', 'w2'],
  ])
  // 150 idle parts: 150 warnings and one error, cut at 100 with the error still first
  const nodes = [['c', 'client', { rps: 10000 }], ['s', 'server', { instances: 1 }]]
  for (let i = 0; i < 150; i++) nodes.push([`x${i}`, 'queue'])
  const many = run(nodes, [['c', 's']])
  assert.strictEqual(many.issues.length, 100)
  assert.strictEqual(many.issues[0].code, 'OVERLOADED')
})

// Intent: "__proto__" is a legal id, and must come out as a plain key rather than rewiring the result object
test('a node named __proto__ is an ordinary key', () => {
  const r = run([['__proto__', 'client', { rps: 10 }], ['s', 'server', { instances: 2 }]], [['__proto__', 's']])
  assert.deepStrictEqual(Object.keys(r.nodes), ['__proto__', 's'])
  assert.ok(Object.hasOwn(r.clients, '__proto__'))
  assert.strictEqual(JSON.parse(JSON.stringify(r)).nodes.s.read, 9)
})

// Intent: the simulator never changes what it is given (the browser reuses the same document), and the same input always gives the same output
test('simulate does not modify its input and is deterministic', () => {
  const checked = validateCanvas(design(
    [['c', 'client', { rps: 500 }], ['lb', 'load-balancer'], ['s', 'server', { autoscale: true }], ['db', 'sql-database']],
    [['c', 'lb'], ['lb', 's'], ['s', 'db']]
  ), LOOKUP)
  const freeze = (o) => { Object.freeze(o); for (const v of Object.values(o)) if (v && typeof v === 'object') freeze(v) }
  freeze(checked.doc)
  const before = JSON.stringify(checked.doc)
  const a = simulate(checked.doc, LOOKUP)
  assert.strictEqual(JSON.stringify(checked.doc), before)
  assert.deepStrictEqual(simulate(checked.doc, LOOKUP), a)
})

// Intent: the run is one pass over the graph, so even the biggest allowed canvas takes a few milliseconds, on every press of Run
test('a full canvas (200 parts, 400 arrows) runs quickly', () => {
  const nodes = [['c', 'client', { rps: 1000 }]]
  for (let i = 1; i < 200; i++) nodes.push([`n${i}`, i % 2 ? 'load-balancer' : 'server', i % 2 ? undefined : { instances: 50 }])
  const edges = []
  for (let i = 1; i < 200 && edges.length < 400; i++) {
    edges.push([i === 1 ? 'c' : `n${i - 1}`, `n${i}`])
    if (i + 2 < 200) edges.push([`n${i}`, `n${i + 2}`])
  }
  const checked = validateCanvas(design(nodes, edges.slice(0, 400)), LOOKUP)
  assert.strictEqual(checked.error, undefined)
  const start = process.hrtime.bigint()
  for (let i = 0; i < 100; i++) simulate(checked.doc, LOOKUP)
  const ms = Number(process.hrtime.bigint() - start) / 1e6 / 100
  assert.ok(ms < 10, `took ${ms} ms per run`)
})

// Intent: autoscale does not hide a single point of failure when the run really used one instance (the bug it guards: `!autoscale && instances === 1`
// skipped every autoscaled server, even one capped at a maximum of 1 or one that stayed at 1 under light load)
test('SINGLE_POINT_OF_FAILURE follows the instances the run used, not the setting: autoscale at 1 is a SPOF, autoscale grown past 1 is not', () => {
  const at = (rps, props) => run([['c', 'client', { rps, readRatio: 1 }], ['s', 'server', props]], [['c', 's']])
  // capped at one instance, so it can never have a spare, whatever the load
  const capped = at(10, { instances: 1, autoscale: true, maxInstances: 1 })
  assert.strictEqual(capped.nodes.s.instances, 1)
  assert.strictEqual(find(capped, 'SINGLE_POINT_OF_FAILURE', 's').severity, 'warning')
  // light load under a roomy maximum: autoscale had no reason to grow it, so it still runs one copy; the advice is about autoscale, not "turn it on"
  const light = at(10, { instances: 1, autoscale: true, maxInstances: 10 })
  assert.match(find(light, 'SINGLE_POINT_OF_FAILURE', 's').message, /Autoscale kept it at 1 instance/)
  // a load that needs 3 instances grows it, so there is no single point of failure
  const grown = at(900, { instances: 1, autoscale: true, maxInstances: 10 })
  assert.strictEqual(grown.nodes.s.instances, 3)
  assert.strictEqual(find(grown, 'SINGLE_POINT_OF_FAILURE'), undefined)
  // the store and cluster branches read settings nothing scales, so they behave as before
  const store = run([['c', 'client', { rps: 10 }], ['s', 'server', { instances: 2 }], ['db', 'sql-database', { replicas: 0 }]], [['c', 's'], ['s', 'db']])
  assert.ok(find(store, 'SINGLE_POINT_OF_FAILURE', 'db'))
})

// Intent: many servers behind one cache that points at many stores still get the per-cache forward check right (the Set lookup replaced a walk over
// the cache's arrows for every server); the numbers must equal what the walk gave: read-through for the stores the cache points at, cache-aside for the other
test('many servers calling one cache that forwards to some stores: read-through for those stores, cache-aside for the rest', () => {
  const servers = 40
  const nodes = [['c', 'client', { rps: 4000, readRatio: 1 }], ['lb', 'load-balancer'], ['k', 'cache', { hitRatio: 0.5 }], ['db1', 'sql-database'], ['db2', 'sql-database']]
  const edges = [['c', 'lb'], ['k', 'db1']]
  for (let i = 0; i < servers; i++) {
    nodes.push([`s${i}`, 'server', { instances: 2 }])
    edges.push(['lb', `s${i}`], [`s${i}`, 'k'], [`s${i}`, 'db1'], [`s${i}`, 'db2'])
  }
  const r = run(nodes, edges)
  // 4000 reads, half miss: db1 gets them from the cache only (read-through), db2 gets them from the servers (cache-aside) and also nothing from the cache
  near(r.nodes.k.read, 4000)
  near(r.nodes.db1.read, 2000)
  near(r.nodes.db2.read, 2000)
})

// Intent: chained multi-consumer queues are re-weighted in order, each from loads that already reflect the queue before it (the bug it guards:
// q2's split was computed from pass-1 numbers taken before q1 was re-weighted, so it gave cc too much and overloaded it)
test('chained multi-consumer queues: the second queue is re-weighted after the first, so a nearly full consumer is not overloaded', () => {
  // q1 sends most traffic to b (a already has 800 of its own), b hands all of it to cc, so cc's other load depends on q1's split;
  // q2 then splits a's traffic between cc and d, and must see cc's real (lower) load, not the pass-1 one
  const r = run(
    [['c1', 'client', { rps: 1000, readRatio: 0 }], ['c3', 'client', { rps: 800, readRatio: 0 }], ['q1', 'queue'], ['a', 'worker', { instances: 10 }], ['b', 'worker', { instances: 10 }],
      ['q2', 'queue'], ['cc', 'worker', { instances: 10 }], ['d', 'worker', { instances: 20 }]],
    [['c1', 'q1'], ['q1', 'a'], ['q1', 'b'], ['c3', 'a'], ['a', 'q2'], ['q2', 'cc'], ['q2', 'd'], ['b', 'cc']]
  )
  const rps = (from, to) => r.edges.find((e) => e.from === from && e.to === to).rps
  // q1: a has 200 spare, b has 1000, so 1 : 5
  near(rps('q1', 'a'), 1000 / 6)
  near(rps('q1', 'b'), 5000 / 6)
  // q2 favours d (cc has 833 of its 1000 from b, d is idle), and cc stays under its limit: 833 + a small share of a's 967 is below 1000
  assert.ok(rps('q2', 'd') > 5 * rps('q2', 'cc'))
  assert.notStrictEqual(r.nodes.cc.status, 'overloaded')
  assert.strictEqual(find(r, 'OVERLOADED'), undefined)
  // the two consumers of q2 together have room for its traffic, so there is no backlog either
  assert.strictEqual(find(r, 'QUEUE_BACKLOG'), undefined)
  // the arrows out of q2 add up to what q2 admits
  near(rps('q2', 'cc') + rps('q2', 'd'), r.nodes.q2.write)
})

// Intent: write-through caches each forward their writes, so a server with no direct store arrow must split its writes across them;
// the bug it guards: both cache arrows got shareW 1, so the store behind two caches counted every write twice (1000 instead of 500)
test('writes through several caches with no direct store arrow are split between them, not counted once per cache', () => {
  const two = run(
    [['c', 'client', { rps: 1000, readRatio: 0.5 }], ['s', 'server', { instances: 4 }], ['a', 'cache'], ['b', 'cache'], ['db', 'sql-database']],
    [['c', 's'], ['s', 'a'], ['s', 'b'], ['a', 'db'], ['b', 'db']]
  )
  assert.deepStrictEqual([two.nodes.a.write, two.nodes.b.write], [250, 250])
  assert.strictEqual(two.nodes.db.write, 500)
  // a single cache is the whole 1 / 1 share: unchanged
  const one = run(
    [['c', 'client', { rps: 1000, readRatio: 0.5 }], ['s', 'server', { instances: 4 }], ['a', 'cache'], ['db', 'sql-database']],
    [['c', 's'], ['s', 'a'], ['a', 'db']]
  )
  assert.strictEqual(one.nodes.a.write, 500)
  assert.strictEqual(one.nodes.db.write, 500)
})

// Intent: a sink forwards nothing, so an arrow out of it is not a call and cannot close a loop; the bug it guards: server -> external service
// -> server was reported as a CYCLE error although no request ever travels back
test('a loop through a sink is ignored: no CYCLE, no ASYNC_LOOP, and the server gets only what the client sends', () => {
  const r = run(
    [['c', 'client', { rps: 1000, readRatio: 0.5 }], ['s', 'server', { instances: 4 }], ['x', 'external-service']],
    [['c', 's'], ['s', 'x'], ['x', 's']]
  )
  assert.deepStrictEqual(codes(r).filter((c) => c === 'CYCLE' || c === 'ASYNC_LOOP'), [])
  assert.deepStrictEqual([r.nodes.s.read, r.nodes.s.write], [500, 500])
  // the arrow out of the sink is drawn but carries nothing
  assert.strictEqual(r.edges[2].rps, 0)
})
