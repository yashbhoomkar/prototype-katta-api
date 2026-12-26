// tests: the HLD judge's costs step (backend/judge2/hld/costs): DeclaredCosts, the work per request on each part. Why: the engine's
// demand is "rate x these counts", so a count that is off by the CDN miss share or the cache hit ratio moves every verdict. Each
// expected number below is worked out by hand in the test, in the style of the walk-through in 22-HLD-JUDGE-PLAN.md section 4.
const { test } = require('node:test')
const assert = require('node:assert')
const { computePaths } = require('../judge2/hld/route')
const { computeCosts, costsFor } = require('../judge2/hld/costs')
const { unitsFor } = require('../judge2/hld/engine')
const { tinySpec, client, server, part, arrows, design, realProblem, realDesign, near } = require('./judge2-hld-kit')

const GET = 'GET /items/{id}'
const POST = 'POST /items'
const run = (spec, d) => computeCosts(spec, d, computePaths(spec, d))
// the count of one (part, op) in one endpoint's costs, or 0 when there is no such row
const count = (costs, endpoint, partId, op) => costsFor(costs, endpoint).rows.find((r) => r.part === partId && r.op === op)?.count ?? 0
// demand on a part: the endpoints' peak rates times their counts, added up (what the engine will do in H4)
const demand = (spec, costs, partId, op) =>
  spec.endpoints.reduce((sum, ep) => sum + ep.peakRps * count(costs, ep.key, partId, op), 0)

// the plan's own walk-through shape: balancer, servers, a cache and a database with one read replica
function walkthrough() {
  return design(
    [
      client('u', 'user'),
      client('a', 'admin'),
      part('lb', 'load-balancer', { nodes: 2 }),
      server('srv', 3),
      part('cache', 'cache', { nodes: 1 }),
      part('db', 'sql-database', { replicas: 1 }),
    ],
    arrows(['u', 'lb'], ['a', 'lb'], ['lb', 'srv'], ['srv', 'cache'], ['srv', 'db']),
  )
}

// Intent: the plan's section 4 walk-through, with the rows in the order the problem lists them
test('walk-through: a read costs a cache get, 0.1 of a database read and 0.1 of a cache set', () => {
  const spec = tinySpec() // 900 reads and 100 writes a second, hit ratio 0.8
  const costs = run(spec, walkthrough())
  const get = costsFor(costs, GET)
  // hit ratio 0.8: a miss is 1 - 0.8 = 0.2 of the reads
  assert.deepStrictEqual(get.rows.filter((r) => !r.volume).map((r) => [r.part, r.op, r.count, r.source]), [
    ['srv', 'handle', 1, 'declared'],
    ['cache', 'get', 1, 'declared'],
    ['db', 'read', 0.2, 'declared'],
    ['cache', 'set', 0.2, 'declared'],
    ['lb', 'forward', 1, 'path'],
  ])
  assert.deepStrictEqual([get.originShare, get.missing, get.skipped], [1, [], []])
  // a write: handled once, written once, no cache work (the problem's rows for it have none)
  assert.deepStrictEqual(costsFor(costs, POST).rows.filter((r) => !r.volume).map((r) => [r.part, r.op, r.count]), [['srv', 'handle', 1], ['db', 'write', 1], ['lb', 'forward', 1]])
})

// Intent: demand is the rate times the counts; this is the arithmetic the engine does in H4
test('walk-through: demand per part is the rate times the counts', () => {
  const spec = tinySpec()
  const costs = run(spec, walkthrough())
  // lb: 900 + 100 = 1,000 a second; the server group: 1,000; the cache: 900 x 1 + 900 x 0.2 = 1,080 operations;
  // the database: 900 x 0.2 = 180 reads and 100 writes
  assert.strictEqual(demand(spec, costs, 'lb', 'forward'), 1000)
  assert.strictEqual(demand(spec, costs, 'srv', 'handle'), 1000)
  assert.ok(near(demand(spec, costs, 'cache', 'get') + demand(spec, costs, 'cache', 'set'), 1080))
  assert.ok(near(demand(spec, costs, 'db', 'read'), 180))
  assert.strictEqual(demand(spec, costs, 'db', 'write'), 100)
})

// Intent: servers of different size must take shares by copies, and the shared cache and database must see the sum
test('servers share a request by their copies, and the cache and database counts are the sum over the servers', () => {
  const d = design(
    [
      client('u', 'user'),
      client('a', 'admin'),
      part('lb', 'load-balancer', {}),
      server('big', 6),
      server('small', 2),
      part('cache', 'cache', {}),
      part('db', 'sql-database', {}),
    ],
    arrows(['u', 'lb'], ['a', 'lb'], ['lb', 'big'], ['lb', 'small'], ['big', 'cache'], ['small', 'cache'], ['big', 'db'], ['small', 'db']),
  )
  const costs = run(tinySpec(), d)
  // 6 of 8 copies take 3/4 of the requests, 2 of 8 take 1/4
  assert.ok(near(count(costs, GET, 'big', 'handle'), 0.75) && near(count(costs, GET, 'small', 'handle'), 0.25))
  // each server asks the one cache once per request it handles, so the cache sees 1 get per read in total
  assert.ok(near(count(costs, GET, 'cache', 'get'), 1))
  assert.ok(near(count(costs, GET, 'db', 'read'), 0.2))
})

// Intent: convention 24: only the CDN miss share reaches the origin; the rest of the chain must see the smaller number
test('a CDN answers its hit share and only the miss share goes on (21 section 13, row 24)', () => {
  // the tiny problem has no cdn row, so give the read one, and a ratio (0.5, so the halves are plain)
  const spec = tinySpec((p, h) => {
    h.costs[GET].unshift({ role: 'cdn', op: 'get', count: 1 })
    h.hidden.cdn_hit_ratio = { value: 0.5, why: 'a test number' }
  })
  const d = design(
    [client('u', 'user'), client('a', 'admin'), part('cdn', 'cdn', { copies: 2 }), part('lb', 'load-balancer', {}), server('srv', 4), part('cache', 'cache', {}), part('db', 'sql-database', {})],
    arrows(['u', 'cdn'], ['cdn', 'lb'], ['a', 'lb'], ['lb', 'srv'], ['srv', 'cache'], ['srv', 'db']),
  )
  const costs = run(spec, d)
  const get = costsFor(costs, GET)
  // the CDN sees every read once; everything behind it sees half; the database sees the cache's miss share (0.2) of that half
  assert.deepStrictEqual(
    [count(costs, GET, 'cdn', 'get'), count(costs, GET, 'lb', 'forward'), count(costs, GET, 'srv', 'handle'), count(costs, GET, 'cache', 'get'), count(costs, GET, 'db', 'read'), count(costs, GET, 'cache', 'set')],
    [1, 0.5, 0.5, 0.5, 0.1, 0.1],
  )
  assert.strictEqual(get.originShare, 0.5)
  // the create goes round the CDN: the balancer sees all of it
  assert.strictEqual(count(costs, POST, 'lb', 'forward'), 1)
  assert.strictEqual(count(costs, POST, 'cdn', 'forward'), 0)
  // balancer demand: 900 x 0.5 + 100 = 550 a second
  assert.strictEqual(demand(spec, costs, 'lb', 'forward'), 550)
})

// Intent: a CDN may only absorb endpoints the problem says it can answer; a create must pass through whole
test('a CDN on the way of an endpoint with no cdn row only forwards, so a create through it is not absorbed', () => {
  const spec = tinySpec((p, h) => {
    h.costs[GET].unshift({ role: 'cdn', op: 'get', count: 1 })
    h.hidden.cdn_hit_ratio = { value: 0.5, why: 'a test number' }
  })
  const d = design(
    [client('u', 'user'), client('a', 'admin'), part('cdn', 'cdn', { copies: 2 }), server('srv', 2), part('db', 'sql-database', {})],
    arrows(['u', 'cdn'], ['a', 'cdn'], ['cdn', 'srv'], ['srv', 'db']),
  )
  const costs = run(spec, d)
  // Why: the problem declared a CDN row for the read only, so the create passes through whole and the CDN only forwards it
  assert.deepStrictEqual([count(costs, POST, 'cdn', 'forward'), count(costs, POST, 'srv', 'handle'), costsFor(costs, POST).originShare], [1, 1, 1])
  assert.deepStrictEqual([count(costs, GET, 'cdn', 'get'), count(costs, GET, 'srv', 'handle')], [1, 0.5])
})

// Intent: hld.yaml's rule: with no cache the miss share is 1, so every lookup reaches the store
test('a drawing with no cache sends every lookup to the store (the miss share is then 1)', () => {
  const d = design(
    [client('u', 'user'), client('a', 'admin'), part('lb', 'load-balancer', {}), server('srv', 2), part('db', 'sql-database', { replicas: 2 })],
    arrows(['u', 'lb'], ['a', 'lb'], ['lb', 'srv'], ['srv', 'db']),
  )
  const spec = tinySpec()
  const costs = run(spec, d)
  const get = costsFor(costs, GET)
  assert.strictEqual(count(costs, GET, 'db', 'read'), 1)
  // the cache rows are dropped, and said so; nothing is "missing" because a cache is optional
  assert.deepStrictEqual(get.skipped, [{ role: 'cache', op: 'get', reason: 'no_part_of_role' }, { role: 'cache', op: 'set', reason: 'no_part_of_role' }])
  assert.deepStrictEqual(get.missing, [])
  assert.strictEqual(demand(spec, costs, 'db', 'read'), 900)
})

// Intent: H-G03 needs the missing work as data; a missing cache must not appear there but a missing database must
test('a drawing with no database has missing work, as data', () => {
  const d = design(
    [client('u', 'user'), client('a', 'admin'), part('lb', 'load-balancer', {}), server('srv', 2), part('cache', 'cache', {})],
    arrows(['u', 'lb'], ['a', 'lb'], ['lb', 'srv'], ['srv', 'cache']),
  )
  const costs = run(tinySpec(), d)
  // Why: this is what H-G03 (the work can be done) will read: the read has no store behind the cache, the write has none at all
  assert.deepStrictEqual(costsFor(costs, GET).missing, [{ role: 'db', op: 'read', reason: 'no_part_of_role' }])
  assert.deepStrictEqual(costsFor(costs, POST).missing, [{ role: 'db', op: 'write', reason: 'no_part_of_role' }])
  // the cache is there, so its rows follow the hit ratio as usual
  assert.ok(near(count(costs, GET, 'cache', 'set'), 0.2))
})

// Intent: two caches or stores must split a count, or the same lookup would be charged to both in full
test('two parts of one role share a count by their units', () => {
  const d = design(
    [client('u', 'user'), client('a', 'admin'), part('lb', 'load-balancer', {}), server('srv', 2), part('c1', 'cache', { nodes: 1 }), part('c3', 'cache', { nodes: 3 }), part('db', 'sql-database', {})],
    arrows(['u', 'lb'], ['a', 'lb'], ['lb', 'srv'], ['srv', 'c1'], ['srv', 'c3'], ['srv', 'db']),
  )
  const costs = run(tinySpec(), d)
  // 1 and 3 nodes: a quarter and three quarters of the lookups
  assert.ok(near(count(costs, GET, 'c1', 'get'), 0.25) && near(count(costs, GET, 'c3', 'get'), 0.75))
  assert.ok(near(count(costs, GET, 'c1', 'get') + count(costs, GET, 'c3', 'get'), 1))
})

// Intent: traffic that never reaches a server must not be charged to one
test('a caller that is not connected loses its share: nothing reaches a server for it', () => {
  const spec = tinySpec((p) => {
    p.endpoints[0].called_by = ['user', 'admin']
  })
  const d = design([client('u', 'user'), client('a', 'admin'), server('srv', 2), part('db', 'sql-database', {})], arrows(['u', 'srv'], ['srv', 'db']))
  const costs = run(spec, d)
  // two callers, each half of the endpoint's traffic; only one is connected
  assert.strictEqual(costsFor(costs, GET).originShare, 0.5)
  assert.strictEqual(count(costs, GET, 'srv', 'handle'), 0.5)
})

// Intent: an unserved endpoint has no server work, and says what could not be done
test('an endpoint nobody serves has no server rows and says so', () => {
  const d = design([client('u', 'user'), client('a', 'admin'), server('srv', 2, [GET])], arrows(['u', 'srv'], ['a', 'srv']))
  const post = costsFor(run(tinySpec(), d), POST)
  assert.deepStrictEqual(post.rows, [])
  assert.deepStrictEqual(post.missing.map((m) => [m.role, m.reason]), [['server', 'no_serving_part'], ['db', 'no_serving_part']])
  assert.strictEqual(post.originShare, 0)
})

// Intent: a call to an outside service is a cost row like any other; its part has no capacity row, but the work must still be counted
test('an outside service a server calls gets the external rows', () => {
  const spec = tinySpec((p, h) => h.costs[POST].push({ role: 'external', op: 'call', count: 2 }))
  const d = design(
    [client('u', 'user'), client('a', 'admin'), server('srv', 2), part('db', 'sql-database', {}), part('pay', 'external-service', {})],
    arrows(['u', 'srv'], ['a', 'srv'], ['srv', 'db'], ['srv', 'pay']),
  )
  const costs = run(spec, d)
  assert.strictEqual(count(costs, POST, 'pay', 'call'), 2)
  assert.strictEqual(d.parts.find((p) => p.id === 'pay').capKind, null)
  assert.deepStrictEqual(costsFor(costs, POST).missing, [])
})

// Intent: same input, same output; and nothing can edit the costs after they are made
test('costs are frozen and the same input gives deep-equal output', () => {
  const spec = tinySpec()
  const a = run(spec, walkthrough())
  const b = run(tinySpec(), walkthrough())
  assert.deepStrictEqual(a, b)
  assert.ok(Object.isFrozen(a) && Object.isFrozen(a[0].rows[0]))
  assert.strictEqual(costsFor(a, 'GET /nope'), null)
})

// ---- the URL shortener ---------------------------------------------------------------------------------------------

// Intent: the plan's walk-through numbers for a real design, worked by hand
test('URL shortener design A (key-value table, cache, no CDN): counts and demand by hand', async () => {
  const spec = await realProblem()
  const costs = run(spec, await realDesign('correct/kv-cache-three-zones'))
  // an open: 1 cache get, a miss is 1 - 0.9 = 0.1 of them: 0.1 table reads and 0.1 cache sets; 3 equal server groups
  const get = costsFor(costs, 'GET /links/{code}')
  assert.deepStrictEqual([count(costs, get.endpoint, 'cache', 'get'), count(costs, get.endpoint, 'store', 'read'), count(costs, get.endpoint, 'cache', 'set')], [1, 0.1, 0.1])
  assert.ok(['api_a', 'api_b', 'api_c'].every((id) => near(count(costs, get.endpoint, id, 'handle'), 1 / 3)))
  assert.deepStrictEqual(get.skipped, [{ role: 'cdn', op: 'get', reason: 'no_part_of_role' }])
  // demand at the peak of 4,000 a second (3,960 opens, 40 creates), as the plan's walk-through works it:
  // balancer 3,960 + 40 = 4,000; cache 3,960 x 1.1 = 4,356; table reads 3,960 x 0.1 = 396; table writes 40
  assert.ok(near(demand(spec, costs, 'lb', 'forward'), 4000))
  assert.ok(near(demand(spec, costs, 'cache', 'get') + demand(spec, costs, 'cache', 'set'), 4356))
  assert.ok(near(demand(spec, costs, 'store', 'read'), 396))
  assert.ok(near(demand(spec, costs, 'store', 'write'), 40))
  // each server group of 22 copies: 4,000 / 3 = 1,333 a second, which is 1,333 / 22 = 60.6 per copy
  assert.ok(near(demand(spec, costs, 'api_a', 'handle') / 22, 4000 / 3 / 22))
})

// Intent: convention 24 on the real problem, worked by hand
test('URL shortener design B (CDN in front): only the CDN miss share reaches the origin', async () => {
  const spec = await realProblem()
  const costs = run(spec, await realDesign('correct/cdn-sql-cache'))
  const key = 'GET /links/{code}'
  // CDN hit ratio 0.8: the origin sees 0.2 of the opens. Behind it: 0.2 cache gets, 0.2 x 0.1 = 0.02 database reads
  assert.deepStrictEqual(
    [count(costs, key, 'cdn', 'get'), count(costs, key, 'lb', 'forward'), count(costs, key, 'cache', 'get'), count(costs, key, 'store', 'read'), count(costs, key, 'cache', 'set')],
    [1, 0.2, 0.2, 0.02, 0.02],
  )
  assert.ok(near(count(costs, key, 'api_a', 'handle'), 0.2 / 3))
  assert.strictEqual(costsFor(costs, key).originShare, 0.2)
  // creates skip the CDN (the marketing tool points at the balancer): the full create reaches the origin
  assert.deepStrictEqual([count(costs, 'POST /links', 'lb', 'forward'), count(costs, 'POST /links', 'store', 'write'), count(costs, 'POST /links', 'cdn', 'forward')], [1, 1, 0])
  // demand: the CDN 3,960; balancer 3,960 x 0.2 + 40 = 832; servers the same 832; cache (0.2 + 0.02) x 3,960 = 871.2; reads 79.2
  assert.ok(near(demand(spec, costs, 'cdn', 'get'), 3960))
  assert.ok(near(demand(spec, costs, 'lb', 'forward'), 832))
  assert.ok(near(['api_a', 'api_b', 'api_c'].reduce((s, id) => s + demand(spec, costs, id, 'handle'), 0), 832))
  assert.ok(near(demand(spec, costs, 'cache', 'get') + demand(spec, costs, 'cache', 'set'), 871.2))
  assert.ok(near(demand(spec, costs, 'store', 'read'), 79.2))
  assert.ok(near(demand(spec, costs, 'store', 'write'), 40))
})

// Intent: a design without a cache must send every open to the database, and say which rows were dropped
test('URL shortener design C (SQL with replicas, no cache, no CDN): every open is a database read', async () => {
  const spec = await realProblem()
  const costs = run(spec, await realDesign('correct/sql-replicas-two-zones'))
  const key = 'GET /links/{code}'
  const get = costsFor(costs, key)
  // no cache: the miss share is 1, so each of the 3,960 opens a second is one read
  assert.deepStrictEqual([count(costs, key, 'store', 'read'), count(costs, key, 'api_a', 'handle'), count(costs, key, 'api_b', 'handle')], [1, 0.5, 0.5])
  assert.deepStrictEqual(get.skipped.map((s) => `${s.role}.${s.op}`), ['cache.get', 'cache.set', 'cdn.get'])
  assert.ok(near(demand(spec, costs, 'store', 'read'), 3960))
  assert.ok(near(demand(spec, costs, 'store', 'write'), 40))
  assert.deepStrictEqual(get.missing, [])
})

// Intent: H-G03 must find a design with no store from the missing rows
test('wrong design no-durable-store: the cache is there, the store is not, and the missing work is named', async () => {
  const costs = run(await realProblem(), await realDesign('wrong/no-durable-store'))
  assert.deepStrictEqual(costsFor(costs, 'GET /links/{code}').missing, [{ role: 'db', op: 'read', reason: 'no_part_of_role' }])
  assert.deepStrictEqual(costsFor(costs, 'POST /links').missing, [{ role: 'db', op: 'write', reason: 'no_part_of_role' }])
})

// Intent: with no cache the table takes every open, which is what the viral-link test relies on
test('wrong design no-cache-hot-partition: with no cache every open is a table read', async () => {
  const costs = run(await realProblem(), await realDesign('wrong/no-cache-hot-partition'))
  assert.strictEqual(count(costs, 'GET /links/{code}', 'store', 'read'), 1)
})

// Intent: the costs step must never throw on any drawing, right or wrong, and must be repeatable
test('every URL shortener drawing costs without throwing, and the costs are the same on a second run', async () => {
  const fs = require('fs')
  const path = require('path')
  const spec = await realProblem()
  const dir = path.join(__dirname, '..', '..', 'content', 'problems2', 'url-shortener', 'hld', 'designs')
  for (const kind of ['correct', 'wrong']) {
    for (const f of fs.readdirSync(path.join(dir, kind))) {
      const file = `${kind}/${f.replace(/\.yaml$/, '')}`
      const first = run(spec, await realDesign(file))
      const second = run(await realProblem(), await realDesign(file))
      assert.deepStrictEqual(first, second, file)
      assert.strictEqual(first.length, 2, file)
    }
  }
})

// ---------- item sizes (`bytes`, 21 section 13 row 73) ----------

// the tiny problem with a size on its two store rows, and a drawing whose store is the given kind
const sized = (bytes) => tinySpec((p, h) => {
  h.costs[GET][2].bytes = bytes
  h.costs[POST][1].bytes = bytes
})
const withStore = (kind) => design(
  [client('u', 'user'), client('a', 'admin'), server('srv', 3), part('cache', 'cache', { nodes: 1 }), part('db', kind, {})],
  arrows(['u', 'srv'], ['a', 'srv'], ['srv', 'cache'], ['srv', 'db']),
)
const rowOf = (costs, endpoint, partId, op) => costsFor(costs, endpoint).rows.find((r) => r.part === partId && r.op === op)

// Intent: a provider bills part of a unit as a whole one, so exactly one unit's size is 1 and one byte more is 2
test('request units round up: exactly a unit is 1, one byte over is 2, for reads of 4 KB and writes of 1 KB', () => {
  for (const kind of ['key_value_store', 'wide_column_store']) {
    assert.deepStrictEqual([4096, 4097, 8192].map((b) => unitsFor(kind, 'read', b)), [1, 2, 2], kind)
    assert.deepStrictEqual([1, 1024, 1025, 10240].map((b) => unitsFor(kind, 'write', b)), [1, 1, 2, 10], kind)
  }
  // a kind charged per request, an unknown op and a kind with no capacity row are 1 whatever the size
  assert.deepStrictEqual([unitsFor('sql_database', 'read', 1e6), unitsFor('object_storage', 'write', 1e6), unitsFor('key_value_store', 'scan', 1e6), unitsFor(null, 'read', 1e6)], [1, 1, 1, 1])
})

// Why the byte rows are left out here and in the walk-through: their work is in bytes (judge2-hld-bytes.test.js)
// Intent: only the limit's work changes; the calls (which latency and loss read) stay, and a row with no size is as before
test('a sized row adds work on a key-value store and leaves the calls, and no size leaves both alone', () => {
  const big = run(sized(10240), withStore('key-value-store'))
  const read = rowOf(big, GET, 'db', 'read')
  assert.deepStrictEqual([read.count, read.work], [0.2, 0.6])
  assert.deepStrictEqual([rowOf(big, POST, 'db', 'write').count, rowOf(big, POST, 'db', 'write').work], [1, 10])
  // the server's own rows have no size
  assert.strictEqual(rowOf(big, GET, 'srv', 'handle').work, 1)
  for (const c of run(tinySpec(), withStore('key-value-store'))) for (const r of c.rows.filter((x) => !x.volume)) assert.strictEqual(r.work, r.count)
  for (const c of run(sized(10240), withStore('sql-database'))) for (const r of c.rows.filter((x) => !x.volume)) assert.strictEqual(r.work, r.count)
})

// Intent: two rows of one (part, op) with different sizes each keep their own units, not the first row's
test('two rows of one operation with different sizes add their own units', () => {
  const spec = tinySpec((p, h) => {
    h.costs[POST][1].bytes = 1024
    h.costs[POST].push({ role: 'db', op: 'write', count: 1, bytes: 3000 })
  })
  const write = rowOf(run(spec, withStore('key-value-store')), POST, 'db', 'write')
  assert.deepStrictEqual([write.count, write.work], [2, 4])
})

// ---------- rows that name other roles (`or`, 21 section 13 row 74) ----------

const orSpec = () => tinySpec((p, h) => { h.costs[POST][1].or = ['object_store', 'search'] })
const postParts = (stores, calls = stores) => {
  const d = design([client('u', 'user'), client('a', 'admin'), server('srv', 2), ...stores], arrows(['u', 'srv'], ['a', 'srv'], ...calls.map((s) => ['srv', s.id])))
  return costsFor(run(orSpec(), d), POST)
}
const written = (post) => post.rows.filter((r) => r.op === 'write').map((r) => [r.part, r.role])

// Intent: the row's own role wins; else the first listed `or` role the server calls; else the row is missing under its own role
test('`or`: own role first, then the listed roles in order, else the row is missing', () => {
  const db = part('db', 'sql-database', {})
  const obj = part('obj', 'object-storage', {})
  const find = part('find', 'search-engine', {})
  assert.deepStrictEqual(written(postParts([db, obj, find])), [['db', 'db']])
  assert.deepStrictEqual(written(postParts([find, obj])), [['obj', 'object_store']])
  assert.deepStrictEqual(written(postParts([find])), [['find', 'search']])
  assert.deepStrictEqual(postParts([]).missing.map((m) => [m.role, m.reason]), [['db', 'no_part_of_role']])
  assert.deepStrictEqual(postParts([obj]).missing, [])
})

// Intent: each serving part uses what IT reaches, and the work is split between them as before
test('`or` is decided per serving part', () => {
  const d = design(
    [client('u', 'user'), client('a', 'admin'), part('lb', 'load-balancer'), server('s1', 2), server('s2', 2), part('db', 'sql-database', {}), part('obj', 'object-storage', {})],
    arrows(['u', 'lb'], ['a', 'lb'], ['lb', 's1'], ['lb', 's2'], ['s1', 'db'], ['s2', 'obj']),
  )
  const post = costsFor(run(orSpec(), d), POST)
  assert.deepStrictEqual(post.rows.filter((r) => r.op === 'write').map((r) => [r.part, r.count]), [['db', 0.5], ['obj', 0.5]])
})
