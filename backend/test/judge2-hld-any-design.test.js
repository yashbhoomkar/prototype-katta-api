// tests: the HLD judge accepts any design that meets the requirements (owner, 2026-12-22), on small drawings of the tiny problem.
// Why one file: each test holds a pair, an honest design that was once refused for not being built the expected way, and a weak
// design that looks like it and must still fail. Together they keep the judge generic without letting it go soft.
const { test } = require('node:test')
const assert = require('node:assert')
const YAML = require('yaml')
const { prepareProblem, judgeDesign } = require('../judge2/hld')
const { computePaths } = require('../judge2/hld/route')
const { computeCosts, costsFor } = require('../judge2/hld/costs')
const { runSteady, runTimeline, breakingPoint } = require('../judge2/hld/engine')
const { GENERIC_RULES, REQUIREMENT_RULES } = require('../judge2/hld/shape')
const { tinyProblem, tinyHld, tinySpec, memoryStore, inputOf, client, server, part, arrows, design, BOTH } = require('./judge2-hld-kit')

const GET = 'GET /items/{id}'
const POST = 'POST /items'
const RULE = Object.fromEntries([...GENERIC_RULES, ...Object.values(REQUIREMENT_RULES)].map((r) => [r.id, r]))

// Why the same steps as the judge: route, costs, then one rule, with the engine at hand for the rule that works out a time
function check(ruleId, d, { spec = tinySpec(), params = {} } = {}) {
  const input = inputOf(spec, d)
  return RULE[ruleId].check(d, spec, { paths: input.paths, costs: input.costs, steady: () => runSteady(input, { multiplier: 1 }) }, params)
}
const codes = (findings) => findings.map((f) => f.code)
const post = { params: { endpoint: POST } }

// Why this problem: a write whose real work (a row and a call outside) may happen after the answer
const laterSpec = () => tinySpec((p, h) => {
  h.costs[POST] = [
    { role: 'server', op: 'handle', count: 1 },
    { role: 'queue', op: 'write', count: 1 },
    { role: 'worker', op: 'handle', count: 1, later: true },
    { role: 'db', op: 'write', count: 1, later: true },
    { role: 'external', op: 'push', count: 1, later: true },
  ]
})
// Why one front for every drawing: only what stands behind the server differs between the designs
const behindServer = (parts, wires) => design(
  [client('u', 'user'), client('a', 'admin'), part('lb', 'load-balancer'), server('s', 8), ...parts],
  arrows(['u', 'lb'], ['a', 'lb'], ['lb', 's'], ...wires),
)
const db = (sizes = { replicas: 1 }, zone = null) => part('db', 'sql-database', sizes, zone)
const push = () => part('ext', 'external-service')
const writeRows = (spec, d) => costsFor(computeCosts(spec, d, computePaths(spec, d)), POST).rows.filter((r) => r.part !== 'lb' && !r.volume).map((r) => [r.part, r.op, r.later ?? false])

// Why: a queue and a worker are one way to do later work, not a requirement; doing it at once meets the same promise
test('later work may be done by the server before it answers, and then counts in the request', () => {
  const spec = laterSpec()
  const inline = behindServer([db(), push()], [['s', 'db'], ['s', 'ext']])
  assert.deepStrictEqual([...check('H-G03', inline, { spec }), ...check('durable_async', inline, { spec, ...post })], [])
  assert.deepStrictEqual(writeRows(spec, inline), [['s', 'handle', false], ['db', 'write', false], ['ext', 'push', false]])
  // weak: nothing anywhere can make the call, so the work is never done
  const noCall = behindServer([db()], [['s', 'db']])
  assert.deepStrictEqual(check('H-G03', noCall, { spec }).map((f) => f.role), ['external'])
})

// Why: p99 can only judge "answer at once" if waiting for an outside service costs time
test('a call to an outside service takes time in the request that waits for it, and none when it is done later', () => {
  const spec = laterSpec()
  const p99 = (d) => runSteady(inputOf(spec, d), { multiplier: 1 }).endpoints.find((e) => e.key === POST)
  const inline = p99(behindServer([db(), push()], [['s', 'db'], ['s', 'ext']]))
  const queued = p99(behindServer([db(), push(), part('q', 'queue'), part('w', 'worker', { copies: 4 })], [['s', 'db'], ['s', 'q'], ['q', 'w'], ['w', 'db'], ['w', 'ext']]))
  assert.ok(inline.p99Ms > 500 && !inline.withinTarget, `${inline.p99Ms}`)
  assert.ok(queued.p99Ms < 100 && queued.withinTarget, `${queued.p99Ms}`)
})

// Why: a saved row that is looked at again is as safe as a queued message, if it is in two zones
test('work saved in a store that a worker looks at is kept and picked up again, with either arrow direction', () => {
  const spec = laterSpec()
  const worker = part('w', 'worker', { copies: 4 })
  // the worker asks the table for new rows, or the table tells the worker of them as well
  for (const feed of [[['w', 'db']], [['db', 'w'], ['w', 'db']]]) {
    const d = behindServer([db(), push(), worker], [['s', 'db'], ...feed, ['w', 'ext']])
    assert.deepStrictEqual([...check('H-G03', d, { spec }), ...check('durable_async', d, { spec, ...post })], [], String(feed))
    // the server saves the row; the worker's looking and its call come after the answer
    assert.deepStrictEqual(writeRows(spec, d), [['s', 'handle', false], ['db', 'write', false], ['w', 'handle', true], ['db', 'write', true], ['ext', 'push', true], ['db', 'read', true]], String(feed))
  }
  // weak: the row waits in one zone only
  const oneZone = behindServer([db({ replicas: 1 }, 'zone-a'), push(), worker], [['s', 'db'], ['w', 'db'], ['w', 'ext']])
  assert.deepStrictEqual(codes(check('durable_async', oneZone, { spec, ...post })), ['single_zone'])
  // weak: the work waits in a cache, which forgets
  const forgets = behindServer([part('c', 'cache'), push(), worker], [['s', 'c'], ['w', 'c'], ['w', 'ext']])
  assert.deepStrictEqual(codes(check('durable_async', forgets, { spec, ...post })), ['no_redelivery'])
})

// Why: what matters is that something that runs code takes the messages off, not what the box is called
test('a server may read a queue: it is a reader like any part that runs code', () => {
  const spec = laterSpec()
  const own = behindServer([db(), push(), part('q', 'queue')], [['s', 'q'], ['q', 's'], ['s', 'db'], ['s', 'ext']])
  assert.deepStrictEqual([...check('H-G03', own, { spec }), ...check('H-G04', own, { spec }), ...check('durable_async', own, { spec, ...post })], [])
  assert.deepStrictEqual(writeRows(spec, own).filter((r) => r[2]).map((r) => r[0]).sort(), ['db', 'ext', 's'])
  // weak: the queue is written and nothing is ever wired to read it
  const unread = behindServer([db(), part('q', 'queue')], [['s', 'q'], ['s', 'db']])
  assert.deepStrictEqual(check('H-G04', unread, { spec }).map((f) => f.part), ['q'])
  assert.deepStrictEqual(codes(check('durable_async', unread, { spec, ...post })), ['queue_not_read'])
})

// Why: the requirement is one winner that is remembered, which several kinds of place can give
test('one place decides for a key: a store, a queue with its reader, or a cache in front of a store that keeps the winner', () => {
  const worker = part('w', 'worker')
  const queued = behindServer([db(), part('q', 'event-stream'), worker], [['s', 'q'], ['q', 'w'], ['w', 'db']])
  const guarded = behindServer([db(), part('c', 'cache'), part('q', 'queue'), worker], [['s', 'c'], ['s', 'q'], ['q', 'w'], ['w', 'db']])
  for (const d of [queued, guarded]) assert.deepStrictEqual(check('atomic_write', d, post), [])
  // weak: the cache decides and nothing keeps what it decided; a topic decides nothing
  assert.deepStrictEqual(codes(check('atomic_write', behindServer([part('c', 'cache')], [['s', 'c']]), post)), ['no_atomic_store'])
  const topic = behindServer([db(), part('q', 'pubsub'), worker], [['s', 'q'], ['q', 'w'], ['w', 'db']])
  assert.deepStrictEqual(codes(check('atomic_write', topic, post)), ['no_atomic_store'])
})

// Why: the requirement is that an accepted write survives a lost zone, wherever it is kept for good
test('an event stream that is itself the store keeps a write; a stream on the way to a one-zone database does not', () => {
  const stream = part('q', 'event-stream', { shards: 2 })
  const only = behindServer([stream], [['s', 'q']])
  assert.deepStrictEqual(check('durable_write', only, post), [])
  assert.deepStrictEqual(check('H-G03', only).filter((f) => f.endpoint === POST), [])
  // weak: a queue drops a message once it is handled, so it is no record
  assert.deepStrictEqual(codes(check('durable_write', behindServer([part('q', 'queue')], [['s', 'q']]), post)), ['no_durable_store'])
  // weak: the stream holds messages for a while; the record is the database, and it is in one zone
  const onTheWay = behindServer([db({}, 'zone-a'), stream, part('w', 'worker')], [['s', 'q'], ['q', 'w'], ['w', 'db']])
  assert.deepStrictEqual(codes(check('durable_write', onTheWay, post)), ['single_zone_store'])
})

// Why: the requirement is a delivery time, so asking again counts when it is quick enough
test('viewers who ask again every few seconds are told in time when the time allowed is long enough', () => {
  const polled = behindServer([db()], [['s', 'db']])
  assert.deepStrictEqual(check('fanout_within', polled, { params: { endpoint: POST, seconds: 5 } }), [])
  // weak: 1 s is shorter than the gap between two asks
  const late = check('fanout_within', polled, { params: { endpoint: POST, seconds: 1 } })
  assert.deepStrictEqual(codes(late), ['no_push_path'])
  assert.match(late[0].message, /within 1 s/)
  // weak: no read reaches what the write changed
  const unseen = tinySpec((p, h) => { h.costs[GET] = [{ role: 'server', op: 'handle', count: 1 }] })
  const d = behindServer([db()], [['s', 'db']])
  const noRead = design(d.parts.map((x) => (x.id === 's' ? server('s', 8, [POST]) : x.kind === 'client' ? client(x.id, x.id === 'u' ? 'user' : 'admin') : part(x.id, x.kind))), arrows(['u', 'lb'], ['a', 'lb'], ['lb', 's'], ['s', 'db']))
  assert.deepStrictEqual(codes(check('fanout_within', noRead, { spec: unseen, params: { endpoint: POST, seconds: 30 } })), ['no_push_path'])
})

// Why 20,000 requests a second: far past one slice of a file store (1,000 writes, 5,000 reads)
const filesSpec = () => tinySpec((p, h) => {
  p.traffic.peak_rps = 20000
  h.costs[GET] = [{ role: 'server', op: 'handle', count: 1 }, { role: 'object_store', op: 'read', count: 1 }]
  h.costs[POST] = [{ role: 'server', op: 'handle', count: 1 }, { role: 'object_store', op: 'write', count: 1 }]
})

// Why: managed file stores add capacity by themselves, but one file still sits in one place
test('a file store grows with load, but one single file has a limit', () => {
  const spec = filesSpec()
  const d = behindServer([part('o', 'object-storage')], [['s', 'o']])
  const input = inputOf(spec, d)
  const store = (report) => report.parts.find((p) => p.id === 'o')
  // 18,000 reads are 4 slices and 2,000 writes are 2: neither is over, and nothing is dropped
  const calm = store(runSteady(input, { multiplier: 1 }))
  assert.deepStrictEqual(calm.groups.map((g) => [g.limit, g.demand, g.capacity, g.dropped]), [['reads_per_second', 18000, 20000, 0], ['writes_per_second', 2000, 2000, 0]])
  assert.notStrictEqual(breakingPoint(input, {}).part, 'o')
  // weak: half of all reads ask for one file, 9,000 a second on one slice of 5,000
  const hot = store(runSteady(input, { multiplier: 1, hotKey: { endpoint: GET, share: 0.5 } }))
  assert.ok(hot.over && hot.dropped > 3000, JSON.stringify(hot))
})

// Why: a search engine is one way to search; another store may, at what a search really costs there
test('a database with its own word index may answer a search; a key-value table cannot', () => {
  const spec = tinySpec((p, h) => { h.costs[GET] = [{ role: 'server', op: 'handle', count: 1 }, { role: 'search', op: 'query', or: ['db'], count: 1 }] })
  const sql = behindServer([db({ replicas: 2 })], [['s', 'db']])
  assert.deepStrictEqual(check('H-G03', sql, { spec }), [])
  const group = runSteady(inputOf(spec, sql), { multiplier: 1 }).parts.find((p) => p.id === 'db').groups.find((g) => g.limit === 'search_queries_per_second')
  // weak: the searches are counted at what a search costs, so three nodes of 100 a second do not carry 900
  assert.deepStrictEqual([group.demand, group.capacity], [900, 300])
  const table = behindServer([part('kv', 'key-value-store')], [['s', 'kv']])
  assert.deepStrictEqual(check('H-G03', table, { spec }).map((f) => [f.endpoint, f.role]), [[GET, 'search']])
})

// Why: counting the index as a second write would refuse a design for work it does not do
test('a database that keeps the record and searches it is indexed by the write itself', () => {
  const spec = tinySpec((p, h) => { h.costs[POST] = [{ role: 'server', op: 'handle', count: 1 }, { role: 'db', op: 'write', count: 1 }, { role: 'worker', op: 'handle', count: 1, later: true }, { role: 'search', op: 'index', or: ['db'], count: 1, later: true }] })
  assert.deepStrictEqual(writeRows(spec, behindServer([db()], [['s', 'db']])), [['s', 'handle', false], ['db', 'write', false]])
  // a second database kept only for searching, filled by a worker, is a write of its own and is counted
  const two = behindServer([part('kv', 'key-value-store'), part('d', 'document-database'), part('q', 'queue'), part('w', 'worker')], [['s', 'kv'], ['s', 'q'], ['q', 'w'], ['w', 'd']])
  assert.deepStrictEqual(writeRows(spec, two).filter((r) => r[1] === 'index').map((r) => r[0]), ['d'])
})

// Why: a share that no design could carry tests nothing; what is left must still break a design with too little room
test('the generic hot key never writes more than half a partition, and says so when it still breaks a design', async () => {
  const p = tinyProblem()
  p.traffic.peak_rps = 20000
  p.endpoints[0].traffic_share = 0.1
  p.endpoints[1].traffic_share = 0.9
  p.caps = { copies: 100, replicas: 2, nodes: 4, shards: 60 }
  const files = { 'tiny/problem.yaml': YAML.stringify(p), 'tiny/hld/hld.yaml': YAML.stringify(tinyHld()), 'tiny/hld/tests.visible.yaml': '[]', 'tiny/hld/tests.hidden.yaml': '[]' }
  const prepared = await prepareProblem({ problem: 'tiny', store: memoryStore(files), mode: 'submit' })
  const drawing = (shards) => ({
    parts: [client('u', 'user'), client('a', 'admin'), part('lb', 'load-balancer', { nodes: 4 }), server('s1', 100, BOTH, 'zone-a'), server('s2', 100, BOTH, 'zone-b'), part('cache', 'cache', { nodes: 2 }), part('kv', 'key-value-store', { shards })],
    arrows: arrows(['u', 'lb'], ['a', 'lb'], ['lb', 's1'], ['lb', 's2'], ['s1', 'cache'], ['s2', 'cache'], ['s1', 'kv'], ['s2', 'kv']),
  })
  const hot = (shards) => judgeDesign(prepared, drawing(shards)).tests.find((t) => t.id === 'H-G10')
  // 40 partitions: 450 other writes on the hot one, plus at most 500 for the one key (5 % would be 900, too many for any design)
  assert.strictEqual(hot(40).status, 'pass', JSON.stringify(hot(40)))
  // weak: 24 partitions leave 750 other writes on each, so there is no room for the popular key
  const weak = hot(24)
  assert.strictEqual(weak.status, 'fail')
  assert.match(JSON.stringify(weak), /at most 500 a second/)
})

// Why: an internal service that a request calls only writes to the queue, so counting it as the reader would let work pile up
test('a server that a serving part calls writes to a queue, it does not read it', () => {
  const inner = server('i', 2, [])
  const called = behindServer([inner, part('q', 'queue')], [['s', 'i'], ['i', 'q']])
  assert.deepStrictEqual(codes(check('H-G04', called)), ['queue_unread'])
  // honest: a server that no request reaches, drawn pointing at the queue, takes messages off it
  assert.deepStrictEqual(check('H-G04', behindServer([inner, part('q', 'queue')], [['s', 'q'], ['i', 'q']])), [])
})

// Why: a part that holds other work is no second copy of this work
test('only holders of the same work count as copies of accepted work', () => {
  const spec = laterSpec()
  const lost = (parts, wires) => codes(check('durable_async', behindServer([db(), push(), ...parts], wires), { spec, ...post }))
  const worker = part('w', 'worker', { copies: 4 })
  const done = [['q', 'w'], ['w', 'db'], ['w', 'ext']]
  // weak: the queued work is in one zone; a regional database that another worker looks at holds none of it
  const oneZone = part('q', 'queue', undefined, 'zone-a')
  assert.deepStrictEqual(lost([oneZone, worker, part('d2', 'sql-database', { replicas: 1 }), part('w2', 'worker')], [['s', 'q'], ...done, ['s', 'd2'], ['w2', 'd2']]), ['single_zone'])
  // weak: nor does a regional queue read by another worker
  assert.deepStrictEqual(lost([oneZone, worker, part('q2', 'queue'), part('w2', 'worker')], [['s', 'q'], ...done, ['s', 'q2'], ['q2', 'w2']]), ['single_zone'])
  // honest: queues in two zones that one worker reads
  assert.deepStrictEqual(lost([oneZone, worker, part('q2', 'queue', undefined, 'zone-b')], [['s', 'q'], ...done, ['s', 'q2'], ['q2', 'w']]), [])
})

// Why: a winner that is forgotten can be won again, and a topic may drop the message before anything keeps it
test('a cache decides only when what it decided is kept somewhere the message cannot be lost on the way to', () => {
  const behind = (kind) => behindServer([db(), part('c', 'cache'), part('q', kind), part('w', 'worker')], [['s', 'c'], ['s', 'q'], ['q', 'w'], ['w', 'db']])
  assert.deepStrictEqual(codes(check('atomic_write', behind('pubsub'), post)), ['no_atomic_store'])
  assert.deepStrictEqual(check('atomic_write', behind('queue'), post), [])
})

// Why: workers that compete for a queue can handle two requests for one key at once
test('a plain queue decides only through a store behind it that can decide', () => {
  const via = (store) => behindServer([store, part('q', 'queue'), part('w', 'worker', { copies: 4 })], [['s', 'q'], ['q', 'w'], ['w', store.id]])
  assert.deepStrictEqual(codes(check('atomic_write', via(part('log', 'event-stream')), post)), ['no_atomic_store'])
  assert.deepStrictEqual(check('atomic_write', via(db()), post), [])
})

// Why: a word search looks in every shard, so shards add no searches a second; only copies do
test('splitting a database into shards adds no word searches a second', () => {
  const searching = (rps) => tinySpec((p, h) => {
    p.traffic.peak_rps = rps
    h.costs[GET] = [{ role: 'server', op: 'handle', count: 1 }, { role: 'search', op: 'query', or: ['db'], count: 1 }]
  })
  const d = behindServer([db({ replicas: 2, shards: 3 })], [['s', 'db']])
  const ofDb = (report) => report.parts.find((p) => p.id === 'db').groups.find((g) => g.limit === 'search_queries_per_second')
  // weak: 900 searches a second on shards that each carry 300 are three times too many. The same nodes take each shard's third of
  // the 100 writes (100 / 3 / 1,000 = 3.33 %), so they are 303.33 % busy and lose 1 - 1 / 3.0333 of the searches
  const steady = ofDb(runSteady(inputOf(searching(1000), d), { multiplier: 1 }))
  assert.deepStrictEqual([steady.demand, steady.capacity], [900, 300])
  assert.ok(Math.abs(steady.dropped - 900 * (1 - 1 / (3 + 1 / 30))) < 1e-6)
  const timed = runTimeline(inputOf(searching(1000), d), {}, { durationS: 3 })
  assert.deepStrictEqual([ofDb(timed).capacity.at(-1), ofDb(timed).busy.at(-1) > 1], [300, true])
  assert.ok(timed.endpoints.find((e) => e.key === GET).errorRate.at(-1) > 0.5)
  // honest: 180 searches a second fit on every shard
  const calm = runTimeline(inputOf(searching(200), d), {}, { durationS: 3 })
  // 180 / 300 = 60 % searches + 20 / 3 / 1,000 = 0.67 % writes
  assert.ok(Math.abs(ofDb(calm).busy.at(-1) - (0.6 + 1 / 150)) < 1e-9)
  assert.strictEqual(calm.endpoints.find((e) => e.key === GET).errorRate.at(-1), 0)
})

// Why: a server that waits for the reader still leaves the rest of the work for later, and that work has to load its parts
test('work left for after the answer still loads its parts when the server waits for the reader', () => {
  const spec = tinySpec((p, h) => {
    h.costs[GET] = [{ role: 'server', op: 'handle', count: 1 }]
    h.costs[POST] = [{ role: 'server', op: 'handle', count: 1 }, { role: 'db', op: 'write', count: 1 }, { role: 'worker', op: 'handle', count: 1, later: true }, { role: 'stream', op: 'write', count: 50, later: true }]
  })
  const d = behindServer([db(), part('log', 'event-stream'), part('q', 'queue'), part('w', 'worker', { copies: 4 })], [['s', 'q'], ['q', 'w'], ['w', 'db'], ['w', 'log']])
  const r = runTimeline(inputOf(spec, d), {}, { durationS: 5 })
  const log = r.parts.find((p) => p.id === 'log').groups.find((g) => g.limit === 'write_records_per_second')
  // weak: 100 writes a second each leave 50 more for later, five times what one stream shard takes, so work piles up
  assert.deepStrictEqual([log.demand.at(-1), log.busy.at(-1)], [1000, 1])
  assert.ok(r.parts.find((p) => p.id === 'w').queue.at(-1) > 100)
  // honest: the request itself waits for the row only, and stays inside its time
  assert.ok(runSteady(inputOf(spec, d), { multiplier: 1 }).endpoints.find((e) => e.key === POST).p99Ms < 200)
})
