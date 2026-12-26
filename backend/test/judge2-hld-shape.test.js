// tests: the shape rules of the HLD judge (backend/judge2/hld/shape): H-G01 to H-G05, the unused-part warning H-Q5 and the four
// requirement rules (durable_write, atomic_write, fanout_within, durable_async), each on small hand-made drawings of the tiny problem
// (1,000 requests a second, 900 reads and 100 writes; test/judge2-hld-kit.js).
// Why: a shape rule decides a Design Error before any engine number is looked at, so a rule that misses a mistake lets a broken
// drawing be judged on numbers that mean nothing, and a rule that sees a mistake that is not there blocks a correct drawing.
const { test } = require('node:test')
const assert = require('node:assert')
const { computePaths } = require('../judge2/hld/route')
const { computeCosts, costsFor } = require('../judge2/hld/costs')
const { GENERIC_RULES, REQUIREMENT_RULES, runGenericRules } = require('../judge2/hld/shape')
const { capacity, tinySpec, client, server, part, arrows, design, BOTH } = require('./judge2-hld-kit')

const GET = 'GET /items/{id}'
const POST = 'POST /items'
const RULE = Object.fromEntries([...GENERIC_RULES, ...Object.values(REQUIREMENT_RULES)].map((r) => [r.id, r]))

// Why a helper: every test runs one rule on one drawing the way the judge does (route, costs, then the rule)
function check(ruleId, d, { spec = tinySpec(), params = {} } = {}) {
  const paths = computePaths(spec, d)
  const costs = computeCosts(spec, d, paths)
  return RULE[ruleId].check(d, spec, { paths, costs, capacity }, params)
}
const codes = (findings) => findings.map((f) => f.code)

// Why this drawing: a complete, ordinary design (balancer, two server groups in two zones, cache, SQL with replicas). Every rule must
// leave it alone; the tests below each break one thing.
const good = (extra = []) => design(
  [client('u', 'user'), client('a', 'admin'), part('lb', 'load-balancer', { nodes: 2 }), server('srvA', 8, BOTH, 'zone-a'), server('srvB', 8, BOTH, 'zone-b'), part('cache', 'cache', { nodes: 2 }), part('db', 'sql-database', { replicas: 2 }), ...extra],
  arrows(['u', 'lb'], ['a', 'lb'], ['lb', 'srvA'], ['lb', 'srvB'], ['srvA', 'cache'], ['srvA', 'db'], ['srvB', 'cache'], ['srvB', 'db']),
)

// ---------- H-G03 with a row that names other roles ----------

// Intent: a row with `or` is served by any of its kinds, the message names the work that cannot be done (never a part to add),
// and a row of the same role without `or` still insists on its own role
test('H-G03: a row with `or` accepts either kind, a row without it still needs its own', () => {
  const spec = tinySpec((p, h) => { h.costs[GET][2].or = ['object_store']; h.costs[POST][1].or = ['object_store'] })
  const mk = (store) => design([client('u', 'user'), client('a', 'admin'), part('lb', 'load-balancer'), server('s', 8), store], arrows(['u', 'lb'], ['a', 'lb'], ['lb', 's'], ['s', store.id]))
  assert.deepStrictEqual(check('H-G03', mk(part('o', 'object-storage')), { spec }), [])
  assert.deepStrictEqual(check('H-G03', mk(part('db', 'sql-database')), { spec }), [])
  const none = check('H-G03', mk(part('c', 'cache')), { spec })
  assert.deepStrictEqual(none.map((x) => [x.endpoint, x.role]), [[GET, 'db'], [POST, 'db']])
  assert.match(none[0].message, /s cannot keep or look up the data the request needs/)
  // only the read may use an object store: the write still needs a database
  const readOnly = tinySpec((p, h) => { h.costs[GET][2].or = ['object_store'] })
  assert.deepStrictEqual(check('H-G03', mk(part('o', 'object-storage')), { spec: readOnly }).map((x) => x.endpoint), [POST])
})

// ---------- the registry ----------

// Intent: the generic rules come in the order the reader sees them, and only the unused-part rule is a warning; the four requirement
// rules are filed by name so a test row can find them
test('the registry holds H-G01 to H-G05, H-G18 and the warning in order, and the four requirement rules by name', () => {
  assert.deepStrictEqual(GENERIC_RULES.map((r) => r.id), ['H-G01', 'H-G02', 'H-G03', 'H-G04', 'H-G05', 'H-G18', 'H-Q5'])
  assert.deepStrictEqual(GENERIC_RULES.filter((r) => r.severity === 'warning').map((r) => r.id), ['H-Q5'])
  assert.deepStrictEqual(Object.keys(REQUIREMENT_RULES).sort(), ['atomic_write', 'durable_async', 'durable_write', 'fanout_within'])
  for (const r of [...GENERIC_RULES, ...Object.values(REQUIREMENT_RULES)]) assert.ok(typeof r.check === 'function' && r.title && r.why, r.id)
})

// Intent: a complete drawing passes every shape rule with no finding at all (a rule that complained about a good drawing would be a Design Error)
test('a complete drawing has no finding from any generic rule', () => {
  for (const { rule, findings } of runGenericRules(good(), tinySpec(), (() => { const d = good(); const paths = computePaths(tinySpec(), d); return { paths, costs: computeCosts(tinySpec(), d, paths), capacity } })())) {
    assert.deepStrictEqual(findings, [], rule.id)
  }
})

// ---------- H-G01 callers on the canvas ----------

// Intent: a caller the description lists but the drawing lacks is named, so the reader knows what to add
test('H-G01: a caller missing from the canvas is named', () => {
  const d = design([client('u', 'user'), part('lb', 'load-balancer'), server('s', 8)], arrows(['u', 'lb'], ['lb', 's']))
  const f = check('H-G01', d)
  assert.deepStrictEqual(codes(f), ['caller_missing'])
  assert.strictEqual(f[0].caller, 'admin')
})

// Intent: a caller that is drawn but has no arrow out can send nothing, which is a different mistake with different advice
test('H-G01: a caller with no arrow out is reported, one with an arrow is not', () => {
  const d = design([client('u', 'user'), client('a', 'admin'), part('lb', 'load-balancer'), server('s', 8)], arrows(['u', 'lb'], ['lb', 's']))
  const f = check('H-G01', d)
  assert.deepStrictEqual(codes(f), ['caller_no_arrow'])
  assert.strictEqual(f[0].part, 'a')
})

// ---------- H-G02 every endpoint is served ----------

// Intent: an endpoint no server lists in its Serves list has no way in at all
test('H-G02: an endpoint that no server serves is reported', () => {
  const d = design([client('u', 'user'), client('a', 'admin'), part('lb', 'load-balancer'), server('s', 8, [GET])], arrows(['u', 'lb'], ['a', 'lb'], ['lb', 's']))
  const f = check('H-G02', d)
  assert.ok(codes(f).includes('no_part_serves') && f.some((x) => x.endpoint === POST))
})

// Intent: a caller whose arrows lead only to a server that does not serve its endpoint is told which server, because that is the usual cause
test('H-G02: a caller that reaches only a server that does not serve its endpoint is told which one', () => {
  const d = design([client('u', 'user'), client('a', 'admin'), part('lb', 'load-balancer'), server('s', 8, [GET]), server('t', 8, [POST])], arrows(['u', 'lb'], ['a', 's'], ['lb', 's'], ['lb', 't']))
  const f = check('H-G02', d)
  const lost = f.find((x) => x.code === 'caller_cannot_reach')
  assert.strictEqual(lost.caller, 'admin')
  assert.deepStrictEqual(lost.parts, ['s'])
  assert.match(lost.message, /does not list POST \/items/)
})

// Intent: a caller with no arrow gets the "no arrow" advice, not the Serves-list one
test('H-G02: a caller with no arrow out cannot reach, and the message says it has no arrow', () => {
  const d = design([client('u', 'user'), client('a', 'admin'), part('lb', 'load-balancer'), server('s', 8)], arrows(['u', 'lb'], ['lb', 's']))
  const f = check('H-G02', d).filter((x) => x.code === 'caller_cannot_reach')
  assert.strictEqual(f.length, 1)
  assert.match(f[0].message, /no arrow out/)
})

// Intent: two balancers pointing at each other are reported as a circle, and the judge does not hang on it
test('H-G02: a circle of forwarding parts is reported', () => {
  const d = design([client('u', 'user'), client('a', 'admin'), part('lb', 'load-balancer'), part('lb2', 'load-balancer'), server('s', 8)], arrows(['u', 'lb'], ['a', 'lb'], ['lb', 'lb2'], ['lb2', 'lb'], ['lb', 's']))
  assert.ok(codes(check('H-G02', d)).includes('cycle'))
})

// ---------- H-G03 the work can be done ----------

// Intent: the tiny problem's reads and writes need a database; a drawing with servers and a cache only cannot do them, and each
// endpoint says so (a cache is not a durable store)
test('H-G03: servers that reach only a cache are missing a database for both endpoints', () => {
  const d = design([client('u', 'user'), client('a', 'admin'), part('lb', 'load-balancer'), server('s', 8), part('cache', 'cache')], arrows(['u', 'lb'], ['a', 'lb'], ['lb', 's'], ['s', 'cache']))
  const f = check('H-G03', d)
  assert.deepStrictEqual(f.map((x) => [x.endpoint, x.role]), [[GET, 'db'], [POST, 'db']])
  assert.match(f[0].message, /cannot keep or look up the data/)
})

// Intent: every server that serves an endpoint must reach the store, not just one of them (the other would do its work with nothing to do it on)
test('H-G03: one of two servers with no store behind it is named', () => {
  const d = design([client('u', 'user'), client('a', 'admin'), part('lb', 'load-balancer'), server('s1', 8), server('s2', 8, BOTH, 'zone-b'), part('db', 'sql-database')], arrows(['u', 'lb'], ['a', 'lb'], ['lb', 's1'], ['lb', 's2'], ['s1', 'db']))
  const f = check('H-G03', d)
  assert.ok(f.length > 0 && f.every((x) => x.role === 'db' && x.parts.join() === 's2'))
})

// Intent: a cache or CDN is never a need; a drawing with no cache and a database passes
test('H-G03: a drawing with a database and no cache passes (a cache is an improvement, not a need)', () => {
  const d = design([client('u', 'user'), client('a', 'admin'), part('lb', 'load-balancer'), server('s', 8), part('db', 'sql-database')], arrows(['u', 'lb'], ['a', 'lb'], ['lb', 's'], ['s', 'db']))
  assert.deepStrictEqual(check('H-G03', d), [])
})

// Intent: there is no one right way to write before the answer. A server may hand the write to a queue and wait for the worker's
// answer (the queue decides per key and the reader writes), as long as the queue cannot lose the message. A topic can lose it
test('H-G03 and atomic_write: a database behind a queue that keeps the message serves a request that waits; a topic does not', () => {
  const parts = (kind) => [client('u', 'user'), client('a', 'admin'), part('lb', 'load-balancer'), server('s', 8), part('q', kind), part('w', 'worker'), part('db', 'sql-database')]
  const wires = [['u', 'lb'], ['a', 'lb'], ['lb', 's'], ['s', 'q'], ['q', 'w'], ['w', 'db']]
  const waits = design(parts('queue'), arrows(...wires))
  assert.deepStrictEqual([...check('H-G03', waits), ...check('atomic_write', waits, { params: { endpoint: POST } })], [])
  const forgets = design(parts('pubsub'), arrows(...wires))
  assert.deepStrictEqual(check('H-G03', forgets).map((x) => [x.endpoint, x.role]), [[GET, 'db'], [POST, 'db']])
  assert.strictEqual(check('atomic_write', forgets, { params: { endpoint: POST } })[0].code, 'no_atomic_store')
})

// Intent: the wait is not free. The queue, the worker and the database all count in the request, so a slow or small one of them
// shows up in the speed and load tests
test('costs: a request that waits for its queue counts the message, the reader and the store in the request', () => {
  const spec = tinySpec()
  const d = design([client('u', 'user'), client('a', 'admin'), part('lb', 'load-balancer'), server('s', 8), part('q', 'queue'), part('w', 'worker'), part('db', 'sql-database')], arrows(['u', 'lb'], ['a', 'lb'], ['lb', 's'], ['s', 'q'], ['q', 'w'], ['w', 'db']))
  const post = costsFor(computeCosts(spec, d, computePaths(spec, d)), POST)
  assert.deepStrictEqual(post.rows.filter((r) => ['q', 'w', 'db'].includes(r.part) && !r.volume).map((r) => [r.part, r.op, r.count, r.later ?? false]), [['db', 'write', 1, false], ['q', 'write', 1, false], ['w', 'handle', 1, false]])
  assert.deepStrictEqual(post.missing, [])
})

// ---------- H-G04 queues have readers ----------

// Intent: a queue with nothing reading it is named; a worker it points to, or a worker that points at it, is a reader
test('H-G04: an unread queue is reported; a worker on either side of it is a reader', () => {
  const base = [client('u', 'user'), client('a', 'admin'), part('lb', 'load-balancer'), server('s', 8), part('db', 'sql-database'), part('q', 'queue')]
  const wires = [['u', 'lb'], ['a', 'lb'], ['lb', 's'], ['s', 'db'], ['s', 'q']]
  const unread = design(base, arrows(...wires))
  assert.deepStrictEqual(check('H-G04', unread).map((f) => f.part), ['q'])
  assert.deepStrictEqual(check('H-G04', design([...base, part('w', 'worker')], arrows(...wires, ['q', 'w']))), [])
  assert.deepStrictEqual(check('H-G04', design([...base, part('w', 'worker')], arrows(...wires, ['w', 'q']))), [])
})

// Intent: a function that writes INTO a queue is not its reader (functions are producers too), so it must not satisfy the rule
test('H-G04: a function that points at a queue does not count as its reader', () => {
  const d = design([client('u', 'user'), client('a', 'admin'), part('lb', 'load-balancer'), server('s', 8), part('db', 'sql-database'), part('q', 'queue'), part('fn', 'function')], arrows(['u', 'lb'], ['a', 'lb'], ['lb', 's'], ['s', 'db'], ['s', 'q'], ['fn', 'q']))
  assert.deepStrictEqual(check('H-G04', d).map((f) => f.part), ['q'])
})

// ---------- H-G05 within the caps ----------

// Intent: the tiny problem caps copies at 10, replicas at 2, nodes at 4, shards at 4; each size over its cap is its own finding that
// names the part and the size, and a size exactly at the cap passes
test('H-G05: each size over its cap is reported, and a size equal to the cap passes', () => {
  const d = design(
    [client('u', 'user'), client('a', 'admin'), part('lb', 'load-balancer', { nodes: 5 }), server('s', 11), part('db', 'sql-database', { replicas: 3 }), part('kv', 'key-value-store', { shards: 4 })],
    arrows(['u', 'lb'], ['a', 'lb'], ['lb', 's'], ['s', 'db']),
  )
  const f = check('H-G05', d)
  assert.deepStrictEqual(f.map((x) => `${x.part}.${x.size}`), ['lb.nodes', 's.copies', 'db.replicas'])
  assert.deepStrictEqual(check('H-G05', good()), [])
})

// Intent: a cap on the number of parts counts what the reader drew, not the callers the problem gave
test('H-G05: a cap on the number of parts counts the drawn parts and not the callers', () => {
  const spec = tinySpec((p) => { p.caps.parts = 5 })
  const five = design([client('u', 'user'), client('a', 'admin'), part('lb', 'load-balancer'), server('s', 8), part('db', 'sql-database'), part('c', 'cache'), part('c2', 'cache'), part('c3', 'cache')], arrows(['u', 'lb']))
  assert.deepStrictEqual(check('H-G05', five, { spec }).map((f) => f.code), ['too_many_parts'])
  const ok = design([client('u', 'user'), client('a', 'admin'), part('lb', 'load-balancer'), server('s', 8), part('db', 'sql-database'), part('c', 'cache'), part('c2', 'cache')], arrows(['u', 'lb']))
  assert.deepStrictEqual(check('H-G05', ok, { spec }), [])
})

// ---------- H-Q5 parts that nothing uses (a warning) ----------

// Intent: 21 section 13 row 5: a part no request uses is a WARNING, never a failure; a part that is used (even only called by a server) is not
test('H-Q5: a part that nothing uses is a warning finding and the rule is a warning rule', () => {
  assert.strictEqual(RULE['H-Q5'].severity, 'warning')
  const f = check('H-Q5', good([part('spare', 'cache')]))
  assert.deepStrictEqual(f.map((x) => [x.code, x.part]), [['unused_part', 'spare']])
})

// Intent: a drawn caller the problem does not have is as pointless as an unused part
test('H-Q5: a caller that the problem does not have is a warning', () => {
  const f = check('H-Q5', good([client('x', 'stranger')]))
  assert.deepStrictEqual(f.map((x) => [x.code, x.part]), [['unknown_caller', 'x']])
})

// ---------- requirement rules ----------

// Intent: durable_write: a write that reaches only a store in one zone is lost with the zone; a regional store, or copies in two
// zones, survive it; a drawing with no durable store at all is reported separately
test('durable_write: a store in one zone fails, a regional store or two zones pass, no store fails differently', () => {
  const wires = [['u', 'lb'], ['a', 'lb'], ['lb', 's']]
  const withStore = (store, extra = []) => design([client('u', 'user'), client('a', 'admin'), part('lb', 'load-balancer'), server('s', 8), store, ...extra], arrows(...wires, ['s', 'db'], ...extra.map((e) => ['s', e.id])))
  const params = { endpoint: POST }
  assert.deepStrictEqual(codes(check('durable_write', withStore(part('db', 'sql-database', {}, 'zone-a')), { params })), ['single_zone_store'])
  assert.deepStrictEqual(check('durable_write', withStore(part('db', 'sql-database', {}, null)), { params }), [])
  assert.deepStrictEqual(check('durable_write', withStore(part('db', 'sql-database', {}, 'zone-a'), [part('db2', 'sql-database', {}, 'zone-b')]), { params }), [])
  const none = design([client('u', 'user'), client('a', 'admin'), part('lb', 'load-balancer'), server('s', 8), part('cache', 'cache')], arrows(...wires, ['s', 'cache']))
  assert.deepStrictEqual(codes(check('durable_write', none, { params })), ['no_durable_store'])
})

// Intent: a row without an endpoint applies to every endpoint, so the rule cannot be dodged by adding one; a row with one looks at that only
test('durable_write: without an endpoint every endpoint is checked, with one only that endpoint', () => {
  const d = design([client('u', 'user'), client('a', 'admin'), part('lb', 'load-balancer'), server('s', 8), part('db', 'sql-database', {}, 'zone-a')], arrows(['u', 'lb'], ['a', 'lb'], ['lb', 's'], ['s', 'db']))
  assert.deepStrictEqual(check('durable_write', d).map((f) => f.endpoint), [GET, POST])
  assert.deepStrictEqual(check('durable_write', d, { params: { endpoint: GET } }).map((f) => f.endpoint), [GET])
})

// Intent: atomic_write: SQL, key-value, document and wide-column stores and an object store's create-only write can decide one
// winner (21 section 13, row 74); a cache alone cannot
test('atomic_write: a SQL store passes and a cache alone fails', () => {
  const mk = (store) => design([client('u', 'user'), client('a', 'admin'), part('lb', 'load-balancer'), server('s', 8), store], arrows(['u', 'lb'], ['a', 'lb'], ['lb', 's'], ['s', store.id]))
  assert.deepStrictEqual(check('atomic_write', mk(part('db', 'sql-database')), { params: { endpoint: POST } }), [])
  assert.deepStrictEqual(check('atomic_write', mk(part('db', 'key-value-store')), { params: { endpoint: POST } }), [])
  assert.deepStrictEqual(codes(check('atomic_write', mk(part('c', 'cache')), { params: { endpoint: POST } })), ['no_atomic_store'])
  assert.deepStrictEqual(check('atomic_write', mk(part('o', 'object-storage')), { params: { endpoint: POST } }), [])
})

// Intent: fanout_within: only a real-time gateway, a topic or a stream gives a push path; polling from servers does not, and the
// time is carried into the message
test('fanout_within: a real-time gateway, a topic or a stream is a push path and plain servers are not', () => {
  const mk = (extra) => design([client('u', 'user'), client('a', 'admin'), part('lb', 'load-balancer'), server('s', 8), ...extra], arrows(['u', 'lb'], ['a', 'lb'], ['lb', 's'], ...extra.map((e) => ['s', e.id])))
  const params = { endpoint: GET, seconds: 2 }
  const none = check('fanout_within', mk([part('db', 'sql-database')]), { params })
  assert.deepStrictEqual(codes(none), ['no_push_path'])
  assert.match(none[0].message, /within 2 s/)
  for (const kind of ['realtime-gateway', 'pubsub', 'event-stream']) assert.deepStrictEqual(check('fanout_within', mk([part('x', kind)]), { params }), [], kind)
})

// Intent: durable_async: a queue or stream hands work out again when a worker dies; a plain topic or nothing does not; a queue with no reader keeps the message but never does it
test('durable_async: a queue with a reader passes; a topic, no queue, or an unread queue fails', () => {
  const mk = (extra, wires) => design([client('u', 'user'), client('a', 'admin'), part('lb', 'load-balancer'), server('s', 8), ...extra], arrows(['u', 'lb'], ['a', 'lb'], ['lb', 's'], ...wires))
  const params = { endpoint: POST }
  assert.deepStrictEqual(check('durable_async', mk([part('q', 'queue'), part('w', 'worker')], [['s', 'q'], ['q', 'w']]), { params }), [])
  assert.deepStrictEqual(codes(check('durable_async', mk([part('t', 'pubsub')], [['s', 't']]), { params })), ['no_redelivery'])
  assert.deepStrictEqual(codes(check('durable_async', mk([], []), { params })), ['no_redelivery'])
  assert.deepStrictEqual(codes(check('durable_async', mk([part('q', 'queue')], [['s', 'q']]), { params })), ['queue_not_read'])
})

// Intent: a rule asked about an endpoint nobody serves finds nothing to complain about (H-G02 reports the real problem)
test('a requirement rule reports nothing for an endpoint that no server serves', () => {
  const d = design([client('u', 'user'), client('a', 'admin'), part('lb', 'load-balancer'), server('s', 8, [GET])], arrows(['u', 'lb'], ['a', 'lb'], ['lb', 's']))
  assert.deepStrictEqual(check('durable_write', d, { params: { endpoint: POST } }), [])
})

// Intent: the canvas does not say which way a reader's arrow goes, so no rule may answer differently for `q -> w` and `w -> q`; a
// worker's write cannot decide who won a request; and a store behind a topic is not safe, because the topic can lose the message
test('requirement rules see a reader drawn either way, and count a store behind a queue only if the queue keeps the message', () => {
  const spec = tinySpec((p, h) => { h.costs['POST /items'].push({ role: 'worker', op: 'handle', count: 1, later: true }) })
  const mk = (kind, reversed, extra) => design(
    [client('u', 'user'), client('a', 'admin'), part('lb', 'load-balancer'), server('s', 8), part('q', kind), part('w', 'worker'), extra],
    arrows(['u', 'lb'], ['a', 'lb'], ['lb', 's'], ['s', 'q'], reversed ? ['w', 'q'] : ['q', 'w'], ['w', extra.id]),
  )
  const rule = (id, d) => codes(check(id, d, { spec, params: { endpoint: POST } }))
  for (const reversed of [false, true]) {
    const stored = mk('queue', reversed, part('db', 'sql-database'))
    assert.deepStrictEqual(rule('durable_write', stored), [])
    // the queue's one reader for a key decides, and the database keeps the result
    assert.deepStrictEqual(rule('atomic_write', stored), [])
    assert.deepStrictEqual(rule('atomic_write', mk('pubsub', reversed, part('db', 'sql-database'))), ['no_atomic_store'])
    assert.deepStrictEqual(rule('fanout_within', mk('queue', reversed, part('g', 'realtime-gateway'))), [])
    assert.deepStrictEqual(rule('durable_write', mk('pubsub', reversed, part('db', 'sql-database'))), ['no_durable_store'])
  }
})
