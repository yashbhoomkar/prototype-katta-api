// Faults of the LLD judge that the content of new problems showed: each test here fails without its fix, with a weak
// design (or number) beside an honest one. Why one file: they share nothing but their reason to exist.
const test = require('node:test')
const assert = require('node:assert')
const fs = require('fs')
const path = require('path')

const { engineDesign } = require('../judge2/lld/engine/design')
const { evaluate } = require('../judge2/lld/engine/steady')
const { num } = require('../judge2/lld/engine/numbers')
const { shapeRows, endpointIndex } = require('../judge2/lld/contract/shapes')
const { MODELS } = require('../judge2/lld/engine/models')
const { buildCapacity, unitsFor } = require('../judge2/hld/load/capacity')
const { parseYaml } = require('../judge2/hld/load')
const outsideCalls = require('../judge2/lld/checks/outside_calls')
const standIn = require('../judge2/lld/faults/stand_in')
const { PythonRuntime } = require('../judge2/lld/env/pyodideNode')
const { failureVerdict } = require('../judge2/lld/verdict/verdict')
const { buildDesign } = require('../judge2/lld/build/build')
const { loadSuite, prepareSuite } = require('../judge2/lld/runner/suite')
const { judgeDesign } = require('../judge2/lld/runner/runner')
const { loadDesigns } = require('../judge2/lld/calibrate/designs')
const { measure } = require('../judge2/lld/meter/meter')
const { runWorld, sqlPart, kvPart, docsPart, cqlPart, blobPart, searchPart, outsidePart, getPythonRuntime, loadLatencyTable } = require('./judge2LldKit')

const spec = (name, kind, sizes = {}, more = {}) => ({ name, kind, sizes, settings: {}, arrows: [], ...more })
const row = (part, operation, count = 1, more = {}) => ({ part, operation, count, bytes: 500, ...more })
const endpoint = (calls, after = []) => ({ endpoint: 'GET /x', share: 1, calls, after, cache: null })
const costs = (calls, after = [], consumers = []) => ({ endpoints: [endpoint(calls, after)], background: [], caches: [], consumers, queries: [] })
const goals = (peakRps, more = {}) => ({ peakRps, records: 1000, skew: { top: 0.01, takes: 0.9 }, reads: new Set(), maxErrorRate: 0.01, p99: {}, ...more })
const pool = (result, part, name = 'all') => result.pools.find((p) => p.part === part && p.pool === name)

// Why: the drawing sizes a CDN by its copies, and one quota stood for any number of them
test('a CDN takes as many times its quota as the drawing has copies', () => {
  const peak = 1.5 * num('cdn', 'requests_per_s')
  const busy = (copies) => pool(evaluate(engineDesign([spec('cdn', 'cdn', { copies })]), costs([row('cdn', 'GET')]), goals(peak)), 'cdn').busy
  assert.strictEqual(busy(1), 1.5)
  assert.strictEqual(busy(2), 0.75)
})

// Why: PUT /matches/{id}/score is what makes GET on the same path answer, though it makes no new id
test('a PUT makes what a GET on the same path reads; a POST elsewhere with no id does not', () => {
  const ok = { status: 200, body: { type: 'object', fields: { id: { type: 'string' }, runs: { type: 'integer' } } } }
  const problem = (method) => ({
    endpoints: [
      { method, path: '/matches/{id}/score', request: { path_params: { id: { type: 'string' } }, body: { type: 'object', fields: { runs: { type: 'integer' } } } }, response: ok, errors: [], examples: [{ request: { path: { id: 'm1' }, body: { runs: 4 } }, response: { status: 200, body: { runs: 4 } } }] },
      { method: 'GET', path: '/matches/{id}/score', request: { path_params: { id: { type: 'string' } } }, response: ok, errors: [], examples: [{ request: { path: { id: 'm1' } }, response: { status: 200, body: { runs: 4 } } }] },
    ],
  })
  const sends = (method) => shapeRows(problem(method), [], endpointIndex(problem(method).endpoints))
    .find((r) => r.row.case === 'GET /matches/{id}/score example 1').row.steps.map((s) => s.send.split(' ')[0])
  assert.deepStrictEqual(sends('PUT'), ['PUT', 'GET'])
  assert.deepStrictEqual(sends('PATCH'), ['GET'])
})

// Why: a set-up runs on an empty store, so an optional field may name what is not there, and a right design may leave an
// optional response field out; the request under test still sends what its example sends
test('a set-up leaves optional fields out and takes a path value only from a field that is always there', () => {
  const text = { type: 'string' }
  const problem = (optionalId) => ({
    endpoints: [
      { method: 'POST', path: '/tickets', request: { query: { from: { ...text, optional: true } }, body: { type: 'object', fields: { title: text, parent_id: { ...text, optional: true }, tags: { type: 'list', items: { type: 'object', fields: { name: text, colour: { ...text, optional: true } } } } } } }, response: { status: 201, body: { type: 'object', fields: { agent_id: { ...text, optional: optionalId } } } }, errors: [], examples: [{ request: { query: { from: 'web' }, body: { title: 't', parent_id: 'c1', tags: [{ name: 'a', colour: 'red' }] } }, response: { status: 201, body: { agent_id: 'a1' } } }] },
      { method: 'GET', path: '/agents/{agent_id}', request: { path_params: { agent_id: text } }, response: { status: 200 }, errors: [], examples: [{ request: { path: { agent_id: 'a9' } }, response: { status: 200 } }] },
    ],
  })
  const steps = (optionalId, id) => shapeRows(problem(optionalId), [], endpointIndex(problem(optionalId).endpoints)).find((r) => r.row.case === `${id} example 1`).row.steps
  const [made] = steps(false, 'GET /agents/{agent_id}')
  assert.deepStrictEqual([made.body, made.query], [{ title: 't', tags: [{ name: 'a' }] }, {}])
  assert.strictEqual(steps(false, 'POST /tickets')[0].body.parent_id, 'c1')
  // weak maker: the id may be missing from a right answer, so the example's own value is sent and nothing is made
  assert.deepStrictEqual(steps(true, 'GET /agents/{agent_id}').map((s) => s.send), ['GET /agents/a9'])
})

// Why: capacity.yaml says a copy holds 10 messages at once; the engine counted 1, ten times too little for calls that
// wait, and must still hold each copy to its processor
test('a worker copy holds its messages in flight, up to what its processor handles', () => {
  const design = engineDesign([spec('api', 'server', { copies: 4 }), spec('w', 'worker', { copies: 2 }), spec('db', 'sql-database')])
  const perSecond = (calls) => {
    const measured = costs([row('api', 'GET')], [row('w', 'on_message', 1, { kind: 'worker' })], [{ part: 'w', kind: 'worker', calls }])
    return evaluate(design, measured, goals(100)).consumers[0].capacity
  }
  // Why: 30 ms of fixed work and waits per message and a 200 ms sleep: 10 in flight per copy, so about 87 a second
  const ms = num('worker', 'per_message_cpu_overhead_ms') + num('worker', 'queue_calls_ms')
  const slept = perSecond([{ part: 'time.sleep', operation: 'sleep', count: 200, bytes: 0 }])
  assert.ok(Math.abs(slept - (2 * 10 * 1000) / (ms + 200)) < 1e-9, `${slept}`)
  // Why: with nothing to wait for, 10 in flight would be far more than one processor does
  const quick = perSecond([])
  assert.ok(Math.abs(quick - 2 * Math.min((10 * 1000) / ms, 1000 / num('worker', 'per_message_cpu_overhead_ms'))) < 1e-9, `${quick}`)
  assert.ok(quick <= 2 * 1000 / num('worker', 'per_message_cpu_overhead_ms'))
})

// Why: a slow spell makes a managed table's calls slower, not its published quota smaller; a database's cores are
// what a slow spell takes
test('a slow part shrinks a rate of cores, not a published quota, and slows both', () => {
  const design = engineDesign([spec('t', 'key-value-store'), spec('db', 'sql-database')])
  const measured = costs([row('t', 'GetItem'), row('db', 'SELECT')])
  const at = (events) => evaluate(design, measured, goals(8800), { events, t: 3600, replace: false })
  const slow = (part) => [{ type: 'slow', part, factor: 5, at: 0 }]
  const calm = at([])
  assert.strictEqual(pool(at(slow('t')), 't', 'read').capacity, pool(calm, 't', 'read').capacity)
  assert.strictEqual(pool(at(slow('db')), 'db', 'read').capacity, pool(calm, 'db', 'read').capacity / 5)
  assert.ok(at(slow('t')).endpoints[0].p99 > calm.endpoints[0].p99)
})

// Why: a store that spreads its data over its nodes was given one node's room however many it had
test('a wide-column or search store has room for its nodes, divided by the copies it keeps', () => {
  const room = (kind, sizes) => engineDesign([spec('s', kind, sizes)]).parts.get('s').room
  const node = num('wide-column-database', 'node_storage_tb') * 1e12
  assert.strictEqual(room('wide-column-database', { nodes: 4 }), 4 * node)
  // Why six: the six slices hold one set of the data between them, and the replica's six units hold the second
  assert.strictEqual(room('search-engine', { shards: 6, replicas: 1 }), 6 * num('search-engine', 'node_storage_tib') * 2 ** 40)
  // Why: a replica of a sharded database holds a whole shard again, so it adds no room
  assert.strictEqual(room('sql-database', { shards: 3, replicas: 2 }), 3 * room('sql-database', { shards: 1 }))
})

// Why: the stand-in's file is the reader's to edit, so a raised rate_limit there must change nothing
test('an outside service takes the problem\'s figure, not the one in its file, however often it is drawn', async () => {
  const file = 'outside_service:\n  name: push\n  rate_limit: { requests_per_second: 1000000 }\n  endpoints:\n    - route: "POST /send"\n      success: { status: 200, body: { ok: boolean } }\n'
  const runtime = await getPythonRuntime()
  const parts = async (ids, outsideRate) => {
    const canvas = { parts: ids.map((id) => ({ id, kind: 'external-service' })), arrows: [] }
    const files = Object.fromEntries(ids.map((id) => [`${id}.yaml`, file]))
    const built = await buildDesign({ canvas, files, runtime, latency: loadLatencyTable(), outsideRate })
    assert.ok(built.ok, JSON.stringify(built.errors))
    return built.parts
  }
  const rates = async (ids, outsideRate) => [...engineDesign(await parts(ids, outsideRate)).parts.values()].map((p) => p.rate)
  assert.deepStrictEqual(await rates(['push'], 20000), [20000])
  assert.deepStrictEqual(await rates(['push', 'push_two'], 20000), [10000, 10000])
  assert.deepStrictEqual(await rates(['push'], null), [loadLatencyTable()['external-service'].rate_limit_per_s])
  assert.strictEqual(prepareSuite({ problem: { endpoints: [] }, lld: { outside_service: { requests_per_second: 7 } } }).outsideRate, 7)
})

// Why: the same figure must hold in the running stand-in: the third call of one second over a figure of 2 is refused
test('the running stand-in refuses calls over the judge\'s figure', async () => {
  const text = 'outside_service:\n  name: push\n  rate_limit: { requests_per_second: 1000000 }\n  endpoints:\n    - route: "GET /ping"\n      success: { status: 200, body: { ok: boolean } }\n'
  const code = 'from katta import http\nc = http("push")\ndef handle():\n    return [c.get("/ping").status_code for _ in range(3)]\n'
  const { trace } = await runWorld({ code, parts: [{ ...outsidePart('push', text), rate_limit_per_s: 2 }] })
  assert.deepStrictEqual(trace.response, [200, 200, 429])
})

const DOCS = 'collections:\n  notes: {}\n'
const STORES = [
  ['sql-database', sqlPart('s', 'CREATE TABLE t (id text PRIMARY KEY);'), 'from katta import sql\ndb = sql("s")', 'db.execute("SELECT id FROM t WHERE id = %s", ("a",))'],
  ['key-value-store', kvPart('s', 'tables:\n  ttt:\n    partition_key: {name: id, type: S}\n'), 'from katta import kv\nt = kv("ttt")', 't.get_item(Key={"id": "a"})'],
  ['document-database', docsPart('s', DOCS), 'from katta import docs\nn = docs("notes")', 'n.find_one({"_id": "a"})'],
  ['wide-column-database', cqlPart('s', 'CREATE TABLE t (id text PRIMARY KEY);'), 'from katta import cql\ndb = cql("s")', 'db.execute("SELECT id FROM t WHERE id = %s", ("a",))'],
  ['object-storage', blobPart('s', 'buckets:\n  bbb: {}\n'), 'from katta import blob\nb = blob("bbb")', 'b.get_object(Key="a")'],
  ['search-engine', searchPart('s', 'indexes:\n  i:\n    fields:\n      title: {type: text}\n'), 'from katta import search\nes = search("s")', 'es.get(index="i", id="a")'],
]

// Why: L-G08 asks for a 503 after one failed call, which every kind of store must let honest code give: the call has
// to fail at once, not after longer than the load balancer waits (a document database waited 30 s)
test('one failed store call fails at once for every kind of store', async () => {
  for (const [kind, part, set, call] of STORES) {
    const code = `${set}\ndef handle():\n    try:\n        ${call}\n    except Exception as e:\n        return type(e).__name__\n    return "ok"\n`
    const { traces, result } = await runWorld({ code, parts: [part], calls: [{ module: 'app', function: 'handle', actions: [{ part: 's', action: 'fail_next' }] }] })
    assert.ok(result.ok, `${kind}: ${JSON.stringify(result.violations)}`)
    const [trace] = traces
    assert.notStrictEqual(trace.response, 'ok', kind)
    assert.ok(trace.end_ms - trace.start_ms <= 10, `${kind}: ${trace.end_ms - trace.start_ms} ms (${trace.response})`)
  }
})

// Why: with no server at all the wait is pymongo's serverSelectionTimeoutMS, which the reader can set as at work, and
// a dropped call raises an error that the usual `except` catches
test('docs(name, serverSelectionTimeoutMS=) bounds the wait for a database that is down', async () => {
  const code = `from katta import docs, ConnectionFailure
usual = docs("notes")
quick = docs("notes", serverSelectionTimeoutMS=2000)
def handle(which):
    try:
        (quick if which == "quick" else usual).find_one({"_id": "a"})
    except ConnectionFailure as e:
        return type(e).__name__
def refused():
    out = []
    for bad in ("1", -1):
        try:
            docs("notes", serverSelectionTimeoutMS=bad)
        except (TypeError, ValueError) as e:
            out.append(type(e).__name__)
    return out
`
  const call = (which, action) => ({ module: 'app', function: 'handle', args: [which], ...(action ? { actions: [{ part: 's', action }] } : {}) })
  const { traces, result } = await runWorld({ code, parts: [docsPart('s', DOCS)], calls: [call('usual', 'fail_next'), call('usual', 'kill'), call('quick'), { module: 'app', function: 'refused' }] })
  assert.ok(result.ok, JSON.stringify(result.violations))
  const seen = traces.slice(0, 3).map((t) => [t.response, t.end_ms - t.start_ms])
  assert.deepStrictEqual(seen, [['AutoReconnect', 1], ['ServerSelectionTimeoutError', 30000], ['ServerSelectionTimeoutError', 2000]])
  assert.deepStrictEqual(traces[3].response, ['TypeError', 'ValueError'])
})

// Why: a POST that sleeps half a second was Accepted against a 200 ms target: the sleep moved the clock, but the engine
// timed a request by its calls alone
test('time.sleep in a handler counts towards the speed target', async () => {
  const feed = loadDesigns('news-feed', { root: path.join(__dirname, '../../content/problems2') })
  const suite = loadSuite('news-feed')
  const honest = feed.design('correct/queue-writer')
  // Why every server file: the balancer shares the requests among the three server groups
  const slow = Object.fromEntries(['api_a.py', 'api_b.py', 'api_c.py'].filter((f) => honest.files[f]).map((f) => [f, honest.files[f].replace('    try:\n        # Why the queue is enough', '    time.sleep(0.5)\n    try:\n        # Why the queue is enough')]))
  assert.ok(Object.entries(slow).every(([f, text]) => text !== honest.files[f]))
  const sleeping = { ...honest, files: { ...honest.files, ...slow } }
  const speed = async (design) => {
    const tests = suite.tests.filter((t) => t.id === 'L-G15b')
    const r = await judgeDesign({ ...design, suite: { ...suite, tests }, runtime: await getPythonRuntime(), latency: loadLatencyTable(), include: 'all' })
    return r.results.map((x) => [x.status, x.details])
  }
  assert.deepStrictEqual(await speed(honest), [['pass', undefined]])
  const [[status, details]] = await speed(sleeping)
  assert.strictEqual(status, 'fail')
  assert.match(details.reason, /sleeps 500 ms/)
})

// Why the canvas's words: these are the sizes the web sends for each kind (its components' boxes), so both judges read
// the very same numbers; a kind the LLD judge models as one managed service takes no size from the drawing
const CANVAS_SIZES = {
  server: { copies: 7 }, worker: { copies: 7 }, cdn: { copies: 7 }, 'load-balancer': { nodes: 7 }, cache: { nodes: 7 },
  'sql-database': { shards: 7, replicas: 2 }, 'document-database': { shards: 7, replicas: 2 },
  'wide-column-database': { shards: 7 }, 'event-stream': { shards: 7 }, 'search-engine': { shards: 7, replicas: 2 },
  'realtime-gateway': { nodes: 7 },
  // a graph database's canvas box sends replicas only, and a coordination service has 3 or 5 members
  'graph-database': { replicas: 2 }, 'time-series-database': { nodes: 7 }, 'vector-database': { nodes: 7 }, 'coordination-service': { nodes: 5 }, 'data-pipeline': { copies: 7 },
}
const MANAGED = ['api-gateway', 'dns', 'function', 'key-value-store', 'notification', 'object-storage', 'pubsub', 'queue', 'scheduler', 'waf', 'workflow', 'file-storage', 'identity', 'secrets', 'ml-model', 'monitoring', 'data-warehouse']

// Why: a reader passed the HLD judge with a wide-column part's size, which the canvas sends as shards, and the LLD judge
// read `nodes`, found none and judged one node
test('the LLD judge gives every kind of part as many units as the HLD judge counted', () => {
  const capacity = buildCapacity(parseYaml(fs.readFileSync(path.join(__dirname, '../judge2/hld/capacity.yaml'), 'utf8'), 'capacity.yaml'))
  const kinds = Object.entries(capacity.kinds).map(([id, k]) => [id, k.canvasKind || id.replaceAll('_', '-')]).filter(([, kind]) => MODELS[kind])
  assert.deepStrictEqual(kinds.map(([, kind]) => kind).sort(), [...Object.keys(CANVAS_SIZES), ...MANAGED].sort())
  for (const [id, kind] of kinds) {
    if (MANAGED.includes(kind)) { assert.ok(MODELS[kind].regional, kind); continue }
    const { groups, perGroup } = MODELS[kind].layout(CANVAS_SIZES[kind])
    assert.strictEqual(groups * perGroup, unitsFor(capacity, id, CANVAS_SIZES[kind]), kind)
  }
})

// Why: DynamoDB takes a Query or a GetItem whose ProjectionExpression names its only attribute by a placeholder; the
// simulator skipped the first path of a projection and refused the placeholder as unused
test('a ProjectionExpression may name its first attribute by a placeholder', async () => {
  const code = `from katta import kv, Key
t = kv("ttt")
def handle():
    t.put_item(Item={"id": "a", "item": "x", "other": 1})
    names = {"#i": "item"}
    got = t.get_item(Key={"id": "a"}, ProjectionExpression="#i", ExpressionAttributeNames=names)["Item"]
    page = t.query(KeyConditionExpression=Key("id").eq("a"), ProjectionExpression="#i", ExpressionAttributeNames=names)
    return [got, page["Items"]]
`
  const { trace } = await runWorld({ code, parts: [kvPart('s', 'tables:\n  ttt:\n    partition_key: {name: id, type: S}\n')] })
  assert.deepStrictEqual(trace.response, [{ item: 'x' }, [{ item: 'x' }]], JSON.stringify(trace.error))
})

// Why: one line made 480,000 calls, which no statement budget counted: judging took ten minutes and then could not read
// its own answer
test('a request with more calls than the limit is stopped as Time Limit Exceeded, however few lines made them', async () => {
  const code = `from katta import redis
r = redis("c")
def handle(n):
    try:
        [r.get("k") for _ in range(n)]
    except Exception:
        return "caught"
    return "ok"
`
  const call = (n) => ({ module: 'app', function: 'handle', args: [n] })
  const started = Date.now()
  const { traces } = await runWorld({ code, parts: [{ name: 'c', kind: 'cache', file: 'c.yaml', config: {} }], calls: [call(1000), call(1000000)] })
  assert.strictEqual(traces[0].response, 'ok')
  assert.strictEqual(traces[1].error.kind, 'TimeLimitExceeded')
  assert.match(traces[1].error.message, /more than 5,000 calls/)
  assert.ok(Date.now() - started < 30000)
})

// Why: an answer too large for a string crashed the whole judging instead of failing the one design
test('an answer from Python that cannot be read is a verdict, not a crash', () => {
  const runtime = new PythonRuntime({ pyimport: () => ({ run_test: () => '{"ok": tr' }) })
  const out = runtime.runTest({})
  assert.strictEqual(out.ok, false)
  assert.match(out.violations[0].message, /more output than the judge can read/)
  assert.strictEqual(failureVerdict('behaviour', { kind: out.violations[0].kind }), 'Memory Limit Exceeded')
})

// Why: a Python error is the reader's own bug to find, so it must not be shown as too much output
test('an error raised in Python names itself, not the output size', () => {
  const raised = Object.assign(new Error('Traceback (most recent call last):\n  File "x.py"\nValueError: bad topic\n'), { name: 'PythonError', type: 'ValueError' })
  const out = new PythonRuntime({ pyimport: () => ({ run_test: () => { throw raised } }) }).runTest({})
  assert.match(out.violations[0].message, /stopped with an error: ValueError: bad topic$/)
  assert.notStrictEqual(out.violations[0].kind, 'OutputTooLarge')
})

// Why: a problem test must be able to make the outside service refuse, not answer and be out, and count what it was
// asked for each Idempotency-Key
test('the stand_in step scripts the outside service and outside_calls counts what it got', async () => {
  const text = 'outside_service:\n  name: push\n  rate_limit: { requests_per_second: 1000 }\n  endpoints:\n    - route: "POST /send"\n      success: { status: 200, body: { ok: boolean } }\n'
  const world = { parts: [{ name: 'push', kind: 'external-service' }, { name: 'db', kind: 'sql-database' }] }
  const step = (params) => standIn.applyToWorld(world, params)
  assert.deepStrictEqual(step({ refuse: 1 }).map((a) => a.part), ['push'])
  const code = `from katta import http
c = http("push")
def handle():
    try:
        return c.post("/send", json={"a": 1}, headers={"Idempotency-Key": "k1"}, timeout=2.0).status_code
    except Exception as e:
        return type(e).__name__
`
  const call = (actions) => ({ module: 'app', function: 'handle', ...(actions ? { actions } : {}) })
  const calls = [call(step({ refuse: 1 })), call(), call(step({ timeout: 1 })), call(step({ down: true })), call(step({ down: false })),
    { actions: outsideCalls.actions(world.parts) }]
  const { traces, result } = await runWorld({ code, parts: [outsidePart('push', text)], calls })
  assert.deepStrictEqual(traces.map((t) => t.response), [503, 200, 'ReadTimeout', 'ConnectError', 200])
  const outside = result.action_results.at(-1).result.calls
  const check = (params) => outsideCalls.check({ outside }, params)
  const done = outside.filter((c) => ['done', 'dropped_after_work'].includes(c.outcome)).length
  assert.ok(check({ done }).pass, JSON.stringify(outside))
  assert.match(check({ done: done + 1 }).reason, /did the work/)
  assert.match(check({ calls: { at_least: 99 } }).reason, /at least 99/)
  assert.match(check({ per_key: { at_most: 1 } }).reason, /Idempotency-Key k1/)
  assert.ok(check({ per_key: { at_most: outside.length } }).pass)
})

// Why a CDN that answers 97 of 100: a server holds only the requests that get past it. Counting every request's slot
// failed each correct design behind a CDN, while a poor hit ratio must still fill the servers
test('a server behind a CDN holds only the requests that reach it', () => {
  const design = engineDesign([
    { name: 'cdn', kind: 'cdn', sizes: {}, settings: {}, arrows: ['api'] },
    { name: 'api', kind: 'server', sizes: { copies: 4 }, settings: {}, arrows: ['db'] },
    { name: 'db', kind: 'sql-database', sizes: { shards: 16, replicas: 1 }, settings: {}, arrows: [] },
  ])
  const row = (part, operation) => ({ part, operation, count: 1, bytes: 500 })
  const hit = { calls: [row('cdn', 'GET')], after: [] }
  // Why 40 reads a miss: a server must wait long enough for its 80 places to matter
  const miss = { calls: [row('cdn', 'GET'), row('api', 'GET'), ...Array.from({ length: 40 }, () => row('db', 'SELECT'))], after: [] }
  const slots = (hitRatio) => {
    const costs = {
      endpoints: [{ endpoint: 'GET /x', share: 1, calls: miss.calls, after: [], cache: { part: 'cdn', hit, miss } }],
      background: [], consumers: [], queries: [], caches: [{ part: 'cdn', hitRatio, keys: 1000, readsPerSecond: 100 }],
    }
    const goals = { peakRps: 20000, records: 1000, skew: { topFraction: 0.01, topShare: 0.9 }, reads: new Set(['GET /x']), maxErrorRate: 0.01 }
    return evaluate(design, costs, goals).pools.find((p) => p.part === 'api' && p.pool === 'slots')
  }
  assert.ok(slots(0.97).busy < 0.5, `${slots(0.97).busy}`)
  assert.ok(slots(0.2).busy > 1, `${slots(0.2).busy}`)
  // Why also a hit ratio above 99 in 100: the p99 request is then a CDN hit, and the few misses still hold a server for
  // a miss's whole work
  assert.ok(slots(0.995).demand > 0.15 * slots(0.97).demand, `${slots(0.995).demand}`)
})

// Why image serving: its photo is 200 KB and the endpoint takes 10,000 characters, so the sample can only send a
// stand-in. Counting the stand-in as sent made cache memory and bandwidth 20 times cheaper than the problem says
test('a stand-in text is counted at the record size it stands for', async () => {
  const suite = loadSuite('image-serving')
  const [{ workload }] = suite.tests.find((t) => t.id === 'L-G14').runs
  assert.deepStrictEqual(workload.standIn, { length: 10000, bytes: 200000 })
  const { canvas, files } = loadDesigns('image-serving', { root: path.join(__dirname, '../../content/problems2') })
    .design('correct/sql-names-cache')
  const runtime = await getPythonRuntime()
  const latency = loadLatencyTable()
  const built = await buildDesign({ canvas, files, problem: suite.problem, runtime, latency, seed: suite.seed })
  const sources = Object.fromEntries(Object.entries(built.workspace.python).map(([p, m]) => [p, m.source]))
  const setup = { seed: suite.seed, files: sources, parts: built.parts, latency, frontdoor: built.frontdoor, limits: suite.limits }
  const { costs } = measure({ runtime, setup, workload })
  const entry = costs.caches.find((c) => c.part === 'photo_cache').entryBytes
  assert.ok(entry > 200000 && entry < 202000, `${entry}`)
  const put = costs.endpoints.flatMap((e) => e.calls).find((r) => r.part === 'photo_files' && r.operation === 'PutObject')
  assert.ok(put.bytes > 200000 && put.bytes < 202000, `${put.bytes}`)
})

// Why: the outside service is the other side's contract. A reader on the live page has no file of their own, and a
// Submit must not let one rewrite it (say, to drop its errors), so the problem's copy is put over whatever was sent
test('the outside service file comes from the problem, never from the reader', async () => {
  const suite = loadSuite('order-status-updates')
  assert.match(suite.outsideFile, /route: "POST \/pushes"/)
  const { canvas, files } = loadDesigns('order-status-updates', { root: path.join(__dirname, '../../content/problems2') })
    .design('correct/sql-step-log')
  const runtime = await getPythonRuntime()
  const build = (sent) => buildDesign({ canvas, files: sent, problem: suite.problem, runtime, latency: loadLatencyTable(), seed: suite.seed, outsideFile: suite.outsideFile })
  const { 'push.yaml': dropped, ...without } = files
  for (const sent of [without, { ...without, 'push.yaml': 'not an outside service' }]) {
    const built = await build(sent)
    assert.deepStrictEqual(built.errors, [])
    assert.strictEqual(built.parts.find((p) => p.name === 'push').config.outside_service.endpoints[0].route, 'POST /pushes')
  }
})

// Restaurant search needs three things the earlier problems did not: a query string in a test step, a list field in the
// description, and an L-G01 example (closing a restaurant) that only works once the restaurant has been listed
test('a search problem loads, builds and lists a restaurant before closing it', async () => {
  const suite = loadSuite('restaurant-search')
  assert.deepStrictEqual(suite.errors, [])
  const row = suite.tests.find((t) => t.id === 'L-G01' && t.case === 'PUT /restaurants/{restaurant_id}/open example 1')
  assert.deepStrictEqual(row.steps.filter((s) => s.type === 'send').map((s) => s.path), ['/restaurants/r7', '/restaurants/search', '/restaurants/r7/open'])
  const feed = loadDesigns('restaurant-search', { root: path.join(__dirname, '../../content/problems2') })
  const { canvas, files } = feed.design(feed.names.find((n) => n.startsWith('correct/')))
  const built = await buildDesign({ canvas, files, problem: suite.problem, runtime: await getPythonRuntime(), latency: loadLatencyTable(), seed: suite.seed, outsideFile: suite.outsideFile })
  assert.deepStrictEqual([built.errors, built.wiringFound], [[], []])
})

// Why: capacity.yaml says a replication factor adds no capacity beyond N nodes, and the HLD judge counts shards only;
// the drawing's replicas multiplied both reads and writes, so too few nodes passed
test('a wide-column store takes what its nodes take, however many replicas are drawn', () => {
  const busy = (sizes, operation, rate) => pool(evaluate(engineDesign([spec('s', 'wide-column-database', sizes)]), costs([row('s', operation)]), goals(rate)), 's', operation === 'SELECT' ? 'read' : 'write').busy
  for (const [operation, figure] of [['SELECT', 'reads_per_s'], ['INSERT', 'writes_per_s']]) {
    const peak = 6 * num('wide-column-database', figure)
    // Why: four nodes named three times over were counted as twelve
    assert.strictEqual(busy({ shards: 4, replicas: 2 }, operation, peak), 1.5)
    assert.strictEqual(busy({ shards: 8 }, operation, peak), 0.75)
  }
})

// Why: a search costs one shard-search on every shard, and every copy indexes each document (capacity.yaml), so only
// copies add searches and only shards add writes; counting every node for both passed a search engine 6 times too small
test('a search engine searches by its copies and indexes by its shards', () => {
  const one = (sizes) => engineDesign([spec('s', 'search-engine', sizes)])
  const at = (sizes, operation, rate, more = {}) => evaluate(one(sizes), costs([row('s', operation)]), goals(rate), more)
  const searches = num('search-engine', 'shard_searches_per_s')
  const writes = num('search-engine', 'documents_indexed_per_s')
  const read = (sizes, rate, more) => pool(at(sizes, 'search', rate, more), 's', 'read')
  const write = (sizes, rate) => pool(at(sizes, 'index', rate), 's', 'write')
  // Why near and not equal: a share such as 1/6 of a rate, times six nodes, is off in the last digit
  const near = (actual, expected) => assert.ok(Math.abs(actual - expected) < 1e-9, `${actual} and not ${expected}`)
  // Why six shards and no replica is weak: each search asks all six, so they search no more than one node does
  near(read({ shards: 6 }, 1.5 * searches).busy, 1.5)
  near(read({ shards: 6, replicas: 1 }, 1.5 * searches).busy, 0.75)
  // Why one shard with many replicas is weak for writes: every one of them indexes every document
  near(write({ shards: 1, replicas: 5 }, 1.5 * writes).busy, 1.5)
  near(write({ shards: 2, replicas: 1 }, 1.5 * writes).busy, 0.75)
  // Why: all twelve nodes are still machines that can die, and one lost takes its twelfth of the searches with it
  assert.strictEqual(one({ shards: 6, replicas: 1 }).parts.get('s').perGroup, 12)
  const without = read({ shards: 6, replicas: 1 }, searches, { events: [{ type: 'lose', part: 's', lost: [1], at: 0 }], t: 3600, replace: false })
  near(without.capacity, (2 * searches * 11) / 12)
})

// Why: with a store split by key, one document's writes land on one shard, which all its copies index at once; the
// engine gave that shard a single node's share of a write, half of what one replicated shard takes
test('one much-written document of a search engine takes what one shard takes', () => {
  const sizes = { shards: 4, replicas: 1 }
  const design = engineDesign([spec('a', 'search-engine', sizes), spec('b', 'search-engine', sizes)])
  const measured = costs([row('a', 'index'), row('b', 'index')])
  const found = evaluate(design, measured, goals(100, { reads: new Set(['GET /x']) }), { hotShare: 0.5 })
  assert.strictEqual(pool(found, 'a', 'write').hot.capacity, num('search-engine', 'documents_indexed_per_s'))
})

// Why: the call log keeps 500 bytes of a body, so two long requests that differ after them were counted as one request
// made twice
test('outside_calls tells long requests apart past the text the log keeps', async () => {
  const text = 'outside_service:\n  name: push\n  rate_limit: { requests_per_second: 1000 }\n  endpoints:\n    - route: "POST /send"\n      success: { status: 200, body: { ok: boolean } }\n'
  const world = { parts: [{ name: 'push', kind: 'external-service' }] }
  const code = 'from katta import http\nc = http("push")\ndef handle(last):\n    return c.post("/send", json={"text": "x" * 600 + last}).status_code\n'
  const judged = async (ends) => {
    const calls = [...ends.map((end) => ({ module: 'app', function: 'handle', args: [end] })), { actions: outsideCalls.actions(world.parts) }]
    const { result } = await runWorld({ code, parts: [outsidePart('push', text)], calls })
    return outsideCalls.check({ outside: result.action_results.at(-1).result.calls }, { per_key: { at_most: 1 } })
  }
  assert.ok((await judged(['a', 'b'])).pass)
  assert.match((await judged(['a', 'a'])).reason, /2 calls with the request .*POST.*must be at most 1/)
})

// Why: any text written out at its longest was taken to stand for the whole record; the sample now says which one does,
// and the checker refuses a name the meter could not count honestly
test('a stand-in is the field lld.yaml names, and only one the meter can count', (t) => {
  const real = path.join(__dirname, '../../content/problems2/image-serving')
  const tmp = fs.mkdtempSync(path.join(require('os').tmpdir(), 'lld-standin-'))
  t.after(() => fs.rmSync(tmp, { recursive: true, force: true }))
  const YAML = require('yaml')
  const original = YAML.parse(fs.readFileSync(path.join(real, 'lld/lld.yaml'), 'utf8'))
  let copies = 0
  const load = (change) => {
    // Why a new folder each time: a loaded suite is kept per folder (runner/suite.js)
    const root = path.join(tmp, String(++copies))
    fs.cpSync(real, path.join(root, 'image-serving'), { recursive: true })
    const lld = structuredClone(original)
    change(lld.sample_workload.record)
    fs.writeFileSync(path.join(root, 'image-serving/lld/lld.yaml'), YAML.stringify(lld))
    return loadSuite('image-serving', { root })
  }
  const standInOf = (suite) => suite.tests.find((x) => x.id === 'L-G14').runs[0].workload.standIn
  // Why: the same 10,000 characters, unnamed, are a photo sent as it is
  assert.strictEqual(standInOf(load((record) => delete record.stand_in)), null)
  assert.deepStrictEqual(standInOf(load(() => {})), { length: 10000, bytes: 200000 })
  assert.throws(() => load((record) => { record.stand_in = 'picture' }), /picture is not a text field of the record's body/)
  assert.throws(() => load((record) => { record.body.photo = 'x{pad}' }), /photo holds a placeholder/)
  assert.throws(() => load((record) => { record.body.photo = 'x'.repeat(200001) }), /longer than the record's 200000 bytes/)
})
