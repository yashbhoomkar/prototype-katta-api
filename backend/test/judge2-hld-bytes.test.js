// tests: the second limits of the HLD judge: bytes a second on servers, workers and stream partitions, the largest item a part
// takes (H-G18), and work that used to count as free (scheduler runs, search indexing). All numbers are worked out by hand on the
// tiny problem (900 reads and 100 writes a second; test/judge2-hld-kit.js).
// Why: a part that moves big items is full long before its requests a second say so, and an op with no row costs nothing at all.
const { test } = require('node:test')
const assert = require('node:assert')
const { analyseLoad } = require('../judge2/hld/engine/steady')
const { opFor, unitsFor } = require('../judge2/hld/engine/ops')
const { costsFor } = require('../judge2/hld/costs')
const { GENERIC_RULES } = require('../judge2/hld/shape')
const { loadProblemSpec } = require('../judge2/hld/load')
const { problemsWithHld } = require('../scripts/hld-calibrate')
const { DEFAULT_ROOT } = require('../judge2/hld/load/nodeStore')
const { capacity, store, tinySpec, client, server, part, arrows, design, inputOf, near } = require('./judge2-hld-kit')

const GET = 'GET /items/{id}'
const POST = 'POST /items'
// Why one drawing shape: callers, one server part, and whatever the test hangs behind it
const behind = (parts, wires) => design([client('u', 'user'), client('a', 'admin'), server('s', 8), ...parts], arrows(['u', 's'], ['a', 's'], ...wires))
const groupsOf = (input, id) => analyseLoad(input, {}).parts.find((p) => p.part.id === id).groups

// Intent: 1 Gbps is 125 MB a second, so 125 MB is one unit of a Gbps limit and 1 MB one unit of an MB limit
test('bytes are counted in the unit of the limit', () => {
  assert.strictEqual(unitsFor('server', 'bytes', 125e6), 1)
  assert.strictEqual(unitsFor('event_stream', 'write_bytes', 1e6), 1)
})

// Intent: big answers fill a server's network before its requests do. By hand: 900 reads x (999,000 + 1,000 header) bytes is
// 900 MB/s = 7.2 Gbps, plus 100 writes x 1,000 bytes = 0.0008 Gbps; 8 copies of 0.78 Gbps are 6.24, so 115 % busy, while
// 1,000 requests on 8 x 200 are only 62.5 %
test('big answers fill a server before requests do', () => {
  const spec = tinySpec((p, h) => { h.costs[GET][2].bytes = 999000 })
  const g = groupsOf(inputOf(spec, behind([part('db', 'sql-database')], [['s', 'db']])), 's')
  assert.ok(near(g.get('network_gbps').aggBusy, 7.2008 / 6.24))
  assert.strictEqual(g.get('requests_per_second').aggBusy, 0.625)
})

// Intent: a CDN's bandwidth is a quota the provider raises, so huge answers do not fail it. By hand: 900 reads of 100 MB are
// 720 Gbps, far over one distribution's 75, and only the request limit is judged
test('a media-heavy CDN design is not failed on bandwidth', () => {
  const spec = tinySpec((p, h) => {
    h.balancer_bytes = { [GET]: 100e6 }
    h.hidden.cdn_hit_ratio = { value: 0.9, why: 'a test number' }
    h.costs[GET].push({ role: 'cdn', op: 'get', count: 1 })
  })
  const d = design([client('u', 'user'), client('a', 'admin'), part('cdn', 'cdn'), server('s', 8), part('db', 'sql-database')], arrows(['u', 'cdn'], ['a', 's'], ['cdn', 's'], ['s', 'db']))
  assert.deepStrictEqual([...groupsOf(inputOf(spec, d), 'cdn').keys()], ['requests_per_second'])
})

// Intent: a worker moves what it works on. By hand: 100 messages of 49,000 + 1,000 bytes a second is 0.04 Gbps, after the answer
test('a worker moves the bytes of the later work it does', () => {
  const spec = tinySpec((p, h) => { h.costs[POST] = [{ role: 'server', op: 'handle', count: 1 }, { role: 'queue', op: 'write', count: 1 }, { role: 'worker', op: 'handle', count: 1, later: true }, { role: 'db', op: 'write', count: 1, later: true, bytes: 49000 }] })
  const d = behind([part('db', 'sql-database'), part('q', 'queue'), part('w', 'worker')], [['s', 'db'], ['s', 'q'], ['q', 'w'], ['w', 'db']])
  assert.ok(near(groupsOf(inputOf(spec, d), 'w').get('network_gbps').demand, 0.04))
})

// Intent: a partition is full by megabytes with few records. By hand: 100 writes of 20,000 bytes are 2 MB/s on a partition that
// takes 1, while 100 records on 1,000 are 10 %. A row with no size is 1 KB: 0.1 MB/s. A stated read spends the shared 2 MB/s.
test('a stream partition is full by MB with few records', () => {
  const spec = (bytes) => tinySpec((p, h) => { h.costs[POST][1] = { role: 'stream', op: 'write', count: 1, ...(bytes && { bytes }) } ; h.costs[POST].push({ role: 'stream', op: 'read', count: 1, ...(bytes && { bytes }) }) })
  const d = () => behind([part('db', 'sql-database'), part('log', 'event-stream')], [['s', 'db'], ['s', 'log']])
  const big = groupsOf(inputOf(spec(20000), d()), 'log')
  assert.strictEqual(big.get('write_mb_per_second').aggBusy, 2)
  assert.strictEqual(big.get('read_mb_per_second').aggBusy, 1)
  assert.strictEqual(big.get('write_records_per_second').aggBusy, 0.1)
  assert.strictEqual(groupsOf(inputOf(spec(null), d()), 'log').get('write_mb_per_second').aggBusy, 0.1)
})

// Intent: 500 KB is over a key-value item (400 KB) and under a document (1,024 KB), and the message says what to do instead
test('H-G18: an item too big for its part is refused, naming the part, size, limit and a way out', () => {
  const rule = GENERIC_RULES.find((r) => r.id === 'H-G18')
  const spec = tinySpec((p, h) => { h.costs[POST][1].bytes = 500 * 1024 })
  const check = (store) => {
    const d = behind([part('store', store)], [['s', 'store']])
    const { paths, costs } = inputOf(spec, d)
    return rule.check(d, spec, { paths, costs, capacity })
  }
  const [found, ...more] = check('key-value-store')
  assert.strictEqual(more.length, 0)
  assert.strictEqual(found.part, 'store')
  assert.match(found.message, /store .* 500 KB, but the most it takes is 400 KB\. Keep the body in object storage/)
  assert.deepStrictEqual(check('document-database'), [])
})

// Intent: a part that only passes the call on is judged on the whole body (an API gateway takes 10 MB)
test('H-G18: a gateway refuses a body over its payload limit', () => {
  const rule = GENERIC_RULES.find((r) => r.id === 'H-G18')
  const spec = tinySpec((p, h) => { h.balancer_bytes = { [POST]: 11 * 1024 * 1024 } })
  const d = design([client('u', 'user'), client('a', 'admin'), part('gw', 'api-gateway'), server('s', 8), part('db', 'sql-database')], arrows(['u', 'gw'], ['a', 'gw'], ['gw', 's'], ['s', 'db']))
  const { paths, costs } = inputOf(spec, d)
  assert.deepStrictEqual(rule.check(d, spec, { paths, costs, capacity }).map((f) => f.part), ['gw'])
})

// Intent: scheduler runs and search indexing spend a limit instead of counting as nothing
test('scheduler runs and search indexing are counted', () => {
  assert.strictEqual(opFor('scheduler', 'forward').limit, 'invocations_per_second')
  const spec = tinySpec((p, h) => { h.costs[POST][1] = { role: 'search', op: 'index', count: 1 } })
  const input = inputOf(spec, behind([part('db', 'sql-database'), part('find', 'search-engine')], [['s', 'db'], ['s', 'find']]))
  // 100 documents a second on one search unit of 4,000
  assert.strictEqual(groupsOf(input, 'find').get('documents_indexed_per_second').aggBusy, 0.025)
  assert.deepStrictEqual(analyseLoad(input, {}).unmodelled, [])
})

// Intent: no op a problem writes may be free on any kind that can play its role. Mirrors shape/placement.js: a store named by
// `or` is used only when it knows the op, so those pairs cannot happen
test('every op in every problem has a row for every kind that can do it', async () => {
  const STORES = new Set(['db', 'object_store', 'search'])
  const free = new Set()
  for (const slug of problemsWithHld(DEFAULT_ROOT)) {
    const spec = await loadProblemSpec(store, slug)
    for (const row of spec.hld.costs.flatMap((c) => c.rows)) {
      for (const role of [row.role, ...row.or]) {
        if (role !== row.role && STORES.has(role)) continue
        for (const kind of Object.values(capacity.kinds).filter((k) => k.role === role)) if (opFor(kind.id, row.op) === null) free.add(`${kind.id}.${row.op} (${slug})`)
      }
    }
  }
  assert.deepStrictEqual([...free], [])
})

// Intent: searches and indexing use one node's CPU, so their shares add up, and only shards add indexing. By hand: 900 searches
// on 16 copies of 100 are 56.25 %, 8,000 documents on one shard of 4,000 are 200 %: 256.25 % together. On 2 shards of 8 copies: 112.5 % + 100 %
test('a search node is as busy as its searches and its indexing together', () => {
  const spec = tinySpec((p, h) => { h.costs[GET][2] = { role: 'search', op: 'query', count: 1 }; h.costs[POST][1] = { role: 'search', op: 'index', count: 80 } })
  const busy = (shards) => groupsOf(inputOf(spec, behind([part('find', 'search-engine', { shards, replicas: 16 / shards - 1 })], [['s', 'find']])), 'find').get('queries_per_second').aggBusy
  assert.ok(near(busy(1), 2.5625))
  assert.ok(near(busy(2), 2.125))
})

// Why: the shares of several dead parts can sum to just over 1, and the error rate must then be 1, never NaN
test('a part that is fully down loses everything, even when its shares round over 1', () => {
  const { keptShare } = require('../judge2/hld/engine/steady')
  const over = 1.000000000001
  assert.equal(keptShare(new Map([['server:a', over]]), new Map([['server:b', over]])), 0)
})
