// The meter (L10a; 23-LLD-JUDGE-PLAN.md sections 3 and 6): MeasuredCosts from a sample workload, the cache's hit-ratio
// model and the query plans (L-G14).
const test = require('node:test')
const assert = require('node:assert')

const { getPythonRuntime, loadLatencyTable } = require('./judge2LldKit')
const { design, listed } = require('./judge2LldDesignKit')
const { loadSuite } = require('../judge2/lld/runner/suite')
const { judgeDesign } = require('../judge2/lld/runner/runner')
const { buildDesign } = require('../judge2/lld/build/build')
const { measure } = require('../judge2/lld/meter/meter')
const { shapeProblems } = require('../judge2/lld/meter/shape')
const { hitRatio } = require('../judge2/lld/meter/hitRatio')
const { sqlScans, tableRows, queries } = require('../judge2/lld/meter/queryPlans')

const LATENCY = loadLatencyTable()
const SUITE = loadSuite('url-shortener')
// Why the suite's own: the tests must measure with the workload the judge uses
const [{ workload }] = SUITE.tests.find((t) => t.id === 'L-G14').runs

// One design built and measured, as L-G14 does it
async function measured({ canvas, files }, sent = workload) {
  const runtime = await getPythonRuntime()
  const built = await buildDesign({ canvas, files, problem: SUITE.problem, runtime, latency: LATENCY, seed: SUITE.seed })
  assert.deepStrictEqual(built.errors, [])
  const sources = Object.fromEntries(Object.entries(built.workspace.python).map(([p, m]) => [p, m.source]))
  const setup = { seed: SUITE.seed, files: sources, parts: built.parts, latency: LATENCY, frontdoor: built.frontdoor, limits: SUITE.limits }
  const out = measure({ runtime, setup, workload: sent })
  assert.strictEqual(out.ok, true, out.reason)
  return out.costs
}
const endpoint = (costs, name) => costs.endpoints.find((e) => e.endpoint === name)
const count = (rows, part, operation) => (rows.find((r) => r.part === part && r.operation === operation) || { count: 0 }).count

test('every correct design: the shape, no failed request and no full read', async () => {
  for (const name of listed('correct')) {
    const costs = await measured(design(`correct/${name}`))
    assert.deepStrictEqual(shapeProblems(costs), [], name)
    assert.deepStrictEqual(costs.endpoints.map((e) => [e.endpoint, e.failed]), [['GET /links/{code}', 0], ['POST /links', 0]], name)
    assert.deepStrictEqual(costs.queries.filter((q) => q.fullReads.length), [], name)
    assert.strictEqual(count(endpoint(costs, 'POST /links').calls, 'link_server', 'POST'), 1, name)
  }
})

test('a cache: hit and miss apart, mixed by the ratio of the reader\'s settings', async () => {
  const costs = await measured(design('correct/sql-cache-aside'))
  const open = endpoint(costs, 'GET /links/{code}')
  assert.strictEqual(count(open.cache.hit.calls, 'links_db', 'SELECT'), 0)
  assert.strictEqual(count(open.cache.miss.calls, 'links_db', 'SELECT'), 1)
  assert.strictEqual(count(open.cache.miss.calls, 'link_cache', 'SET'), 1)
  // Why near the hot share of 0.9: each of today's 1 million hot links is read about every 5 minutes and its entry lives
  // a day, and 1 GiB holds them all
  assert.ok(open.cache.hitRatio > 0.85 && open.cache.hitRatio < 0.92, `${open.cache.hitRatio}`)
  assert.ok(Math.abs(count(open.calls, 'links_db', 'SELECT') - (1 - open.cache.hitRatio)) < 1e-9)
  const [cache] = costs.caches
  // Why two counts: the cache is sized for today's links, the tables are judged at the size they grow to
  assert.deepStrictEqual([cache.part, cache.policy, cache.ttlSeconds, cache.memoryBytes, cache.keys, costs.records], ['link_cache', 'allkeys-lru', 86400, 1024 ** 3, 100000000, 428500000])
  // Why: the sample's records are the problem's 500 bytes, so memory per entry is realistic
  assert.ok(cache.entryBytes > 500 && cache.entryBytes < 800, `${cache.entryBytes}`)
})

test('work after the answer is kept apart from the request', async () => {
  const create = endpoint(await measured(design('correct/sql-queue-expiry')), 'POST /links')
  // Why a third: one of the three create variants expires, and only that one sends a message
  assert.strictEqual(count(create.calls, 'link_jobs', 'SendMessage'), 1 / 3)
  assert.strictEqual(count(create.calls, 'link_writer', 'on_message'), 0)
  assert.strictEqual(count(create.after, 'link_writer', 'on_message'), 1 / 3)
  assert.strictEqual(count(create.after, 'links_db', 'UPDATE'), 1 / 3)
})

test('the same design measured twice gives the same costs', async () => {
  assert.deepStrictEqual(await measured(design('correct/sql-queue-expiry')), await measured(design('correct/sql-queue-expiry')))
})

test('a CDN in front: its hits reach no server', async () => {
  const d = design('correct/sql-unique-catch')
  d.canvas.parts.push({ id: 'cdn', kind: 'cdn' })
  d.canvas.arrows = [...d.canvas.arrows.map((a) => (a.to === 'lb' ? { from: a.from, to: 'cdn' } : a)), { from: 'cdn', to: 'lb' }]
  d.files['cdn.yaml'] = 'cdn:\n  origin: lb\n  behaviors:\n    - path: "/links/*"\n      cache: true\n      ttl: { min_seconds: 0, default_seconds: 60, max_seconds: 60 }\n'
  const costs = await measured(d)
  const open = endpoint(costs, 'GET /links/{code}')
  assert.strictEqual(count(open.cache.hit.calls, 'link_server', 'GET'), 0)
  assert.strictEqual(count(open.cache.miss.calls, 'link_server', 'GET'), 1)
  // Why no memory limit: an edge cache forgets by time only, so hot links read within 60 s are the only hits
  assert.deepStrictEqual([costs.caches[0].memoryBytes, costs.caches[0].ttlSeconds], [null, 60])
  // Why low: 1 million hot links read within a 60 s life are few
  assert.ok(open.cache.hitRatio > 0.1 && open.cache.hitRatio < 0.2, `${open.cache.hitRatio}`)
})

test('L-G14: a query with no index on a big table names the file and line', async () => {
  const tests = SUITE.tests.filter((t) => t.id === 'L-G14')
  const r = await judgeDesign({ ...design('wrong/url-lookup-no-index'), suite: { ...SUITE, tests }, runtime: await getPythonRuntime(), latency: LATENCY })
  assert.strictEqual(r.verdict, "Doesn't Scale")
  assert.strictEqual(r.stage, 'design')
  const source = design('wrong/url-lookup-no-index').files['link_server.py'].split('\n')
  const line = source.findIndex((l) => l.includes('WHERE url = %s')) + 1
  assert.strictEqual(r.results[0].summary, `Queries on big tables use an index: links_db: the query on line ${line} of link_server.py reads all of links (about 429 million rows). Add an index on url. It ran: SELECT count(*) FROM links WHERE url = %s`)
})

test('L-G14: a document find with no index is a full read, and an index on the field clears it', async () => {
  const d = design('correct/sql-unique-catch')
  d.canvas.parts = d.canvas.parts.map((p) => (p.id === 'links_db' ? { id: 'links_db', kind: 'document-database' } : p))
  delete d.files['links_db.sql']
  d.files['link_server.py'] = [
    'from katta import APIRouter, BaseModel, HTTPException, docs',
    'router = APIRouter()',
    'links = docs("links")',
    'class CreateLink(BaseModel):',
    '    url: str',
    '    alias: str | None = None',
    '    expires_in_days: int | None = None',
    '@router.get("/links/{code}")',
    'def open_link(code: str):',
    '    row = links.find_one({"code": code})',
    '    if row is None:',
    '        raise HTTPException(404, detail={"error": "not_found"})',
    '    return {"code": code, "url": row["url"]}',
    '@router.post("/links", status_code=201)',
    'def create_link(body: CreateLink):',
    '    code = body.alias or "c%06d" % links.count_documents({})',
    '    links.insert_one({"code": code, "url": body.url})',
    '    return {"code": code, "url": body.url}',
  ].join('\n')
  d.files['links_db.yaml'] = 'collections:\n  links:\n    indexes: []\n'
  const bad = (await measured(d)).queries.filter((q) => q.fullReads.length)
  assert.deepStrictEqual(bad.map((q) => [q.statement, q.line, q.column]), [['count_documents links', 16, null], ['find links', 10, 'code']])
  d.files['links_db.yaml'] = 'collections:\n  links:\n    indexes:\n      - keys: {code: 1}\n'
  assert.deepStrictEqual((await measured(d)).queries.filter((q) => q.fullReads.length).map((q) => q.statement), ['count_documents links'])
})

test('full reads: scans, aliases, index scans, passing indexes; a LIMIT alone stops early', () => {
  const scans = (sql, ...plan) => sqlScans(sql, plan)
  assert.deepStrictEqual(scans('SELECT * FROM links AS l WHERE l.url = %s', 'SCAN l'), ['links'])
  assert.deepStrictEqual(scans('SELECT count(*) FROM links', 'SCAN links USING COVERING INDEX i'), ['links'])
  assert.deepStrictEqual(scans('SELECT * FROM links WHERE code = %s', 'SEARCH links USING INDEX i (code=?)'), [])
  assert.deepStrictEqual(scans('SELECT * FROM a, b WHERE a.x = b.y', 'SCAN a', 'SEARCH b USING AUTOMATIC COVERING INDEX (y=?)'), ['a', 'b'])
  assert.deepStrictEqual(scans('SELECT * FROM links LIMIT 10', 'SCAN links'), [])
  assert.deepStrictEqual(scans('SELECT * FROM links ORDER BY url LIMIT 10', 'SCAN links', 'USE TEMP B-TREE FOR ORDER BY'), ['links'])
  assert.deepStrictEqual(scans('SELECT * FROM links WHERE url = %s LIMIT 1', 'SCAN links'), ['links'])
})

// Why each form: a table read in full was missed when its alias was lost, so the plan's name matched no table
test('full reads: an alias is read from the FROM, JOIN, UPDATE and INTO parts only', () => {
  const scans = (sql, ...plan) => sqlScans(sql, plan)
  // Why this one first: the column list's comma and the FROM after it were read as a table and its alias
  assert.deepStrictEqual(scans('SELECT code, url FROM links AS l WHERE url = %s', 'SCAN l'), ['links'])
  assert.deepStrictEqual(scans('SELECT code, url FROM links l WHERE url = %s', 'SCAN l'), ['links'])
  assert.deepStrictEqual(scans('SELECT a.x, b.y FROM hits h, public.links AS l WHERE h.code = l.code', 'SCAN h', 'SCAN l'), ['hits', 'links'])
  assert.deepStrictEqual(scans('SELECT u.n, l.url FROM (SELECT code, count(*) AS n FROM hits AS h GROUP BY code) AS u, links l', 'SCAN h', 'SCAN l'), ['hits', 'links'])
  assert.deepStrictEqual(scans('SELECT code, url FROM links AS l WHERE EXISTS (SELECT 1, code FROM hits h WHERE h.code = l.code)', 'SCAN l', 'SCAN h'), ['links', 'hits'])
  assert.deepStrictEqual(scans("UPDATE links AS l SET url = 'from links x' WHERE url = %s", 'SCAN l'), ['links'])
  assert.deepStrictEqual(scans('DELETE FROM links l WHERE url = %s', 'SCAN l'), ['links'])
  assert.deepStrictEqual(scans('SELECT url, extract(epoch from expires_at) FROM "links" WHERE url = %s', 'SCAN links'), ['links'])
})

test('a table that does not grow keeps its few rows; one that grows is as big as the data', () => {
  const rows = tableRows({ db: { links: 50, settings: 1 } }, { db: { links: 112, settings: 1 } }, 1000000)
  assert.deepStrictEqual([...rows], [['db links', 1000000], ['db settings', 1]])
})

test('hit ratio: expiry, memory, policy', () => {
  const base = { keys: 1000000, topFraction: 0.01, topShare: 0.9, readsPerSecond: 1000, entryBytes: 100, capacityBytes: Infinity, policy: 'allkeys-lru', ttlSeconds: null }
  const ratio = (over) => hitRatio({ ...base, ...over })
  // Why 1: nothing expires and everything fits
  assert.strictEqual(ratio({}), 1)
  // Why x / (1 + x): a key read r times a second with a time to live T hits rT of every 1 + rT reads
  const one = hitRatio({ ...base, keys: 1, topFraction: 1, topShare: 1, readsPerSecond: 2, ttlSeconds: 3 })
  assert.ok(Math.abs(one - 6 / 7) < 1e-9, `${one}`)
  // Why near the hot share: memory for 20,000 keys holds most of the 10,000 hot ones and few others
  const tight = ratio({ capacityBytes: 20000 * 100 })
  assert.ok(tight > 0.8 && tight < 0.95, `${tight}`)
  assert.ok(ratio({ capacityBytes: 40000 * 100 }) > tight)
  assert.ok(ratio({ capacityBytes: 20000 * 100, policy: 'allkeys-lfu' }) > tight)
  assert.ok(ratio({ capacityBytes: 20000 * 100, policy: 'allkeys-random' }) < tight)
  assert.ok(ratio({ capacityBytes: 20000 * 100, ttlSeconds: 1 }) < tight)
  assert.strictEqual(ratio({ readsPerSecond: 0 }), 0)
  assert.strictEqual(ratio({ capacityBytes: 0 }) < 1e-6, true)
})

// Why: a timer's work comes whether or not requests do, so the engine must not multiply it by the traffic
test('a scheduled job is background work, per second and not per request', async () => {
  const d = design('correct/sql-unique-catch')
  d.canvas.parts.push({ id: 'ticker', kind: 'scheduler' }, { id: 'beats', kind: 'queue' })
  d.canvas.arrows.push({ from: 'ticker', to: 'beats' })
  d.files['ticker.yaml'] = 'schedules:\n  beat:\n    every: 1 minute\n    target: beats\n    payload: { beat: true }\n'
  d.files['beats.yaml'] = 'queues:\n  beats: {}\n'
  const costs = await measured(d)
  assert.deepStrictEqual(shapeProblems(costs), [])
  const beat = costs.background.find((r) => r.part === 'beats')
  assert.ok(beat && beat.perSecond > 0.005 && beat.perSecond < 0.05, JSON.stringify(costs.background))
  assert.ok(costs.endpoints.every((e) => ![...e.calls, ...e.after].some((r) => r.part === 'beats')))
})

// Why: a key-value Scan reads every item as surely as a SQL scan does; with a Limit it stops
test('full reads: a key-value scan is one unless it has a limit', () => {
  const hop = (bounded) => ({ part: 'kv', operation: 'scan', detail: { table: 'links', bounded, meter: { at: ['a.py', 3] } } })
  const rows = new Map([['kv links', 1000000]])
  const found = (bounded) => queries([{ request_id: 'r1', hops: [hop(bounded)] }], rows, 10000).flatMap((q) => q.fullReads)
  assert.deepStrictEqual(found(false), [{ table: 'links', rows: 1000000 }])
  assert.deepStrictEqual(found(true), [])
})

// Why: a trace's status is `status_code`, so a count read from `status` was 0 however many requests failed
test('a request answered with 500 or above is counted as failed', async () => {
  const d = design('correct/sql-unique-catch', (files) => ({ ...files, 'link_server.py': files['link_server.py'].replace('        fail(400, "invalid_code")\n', '        fail(400, "invalid_code")\n    fail(503, "unavailable")\n') }))
  const open = endpoint(await measured(d), 'GET /links/{code}')
  assert.ok(open.samples > 0)
  assert.strictEqual(open.failed, open.samples)
})

// Why: a counter, a create's SET and a note under another key are not the entry a later open reads, so they must change
// neither its size nor its time to live
test('a cache entry is weighed only by what a miss wrote for the key it read', async () => {
  const base = design('correct/sql-cache-aside')
  const other = design('correct/sql-cache-aside', (files) => ({
    ...files,
    'link_server.py': files['link_server.py']
      .replace('    hit = cached(code)\n', '    hit = cached(code)\n    cache.incr("opens:" + code)\n    cache.hset("seen:" + code, "a", "1")\n    cache.set("note:" + code, "y" * 5000, ex=5)\n')
      .replace('    out = {"code": code, "url": body.url}\n', '    cache.set("new:" + code, "z" * 5000, ex=5)\n    out = {"code": code, "url": body.url}\n'),
  }))
  assert.notStrictEqual(other.files['link_server.py'], base.files['link_server.py'])
  const [want] = (await measured(base)).caches
  const [got] = (await measured(other)).caches
  assert.deepStrictEqual([got.ttlSeconds, got.entryBytes], [want.ttlSeconds, want.entryBytes])
})

// Why: HSET then EXPIRE is how a hash entry gets its time to live; EXPIRE stores nothing, yet its entry is the same one
test('a fill made of two writes has the time to live of the second', async () => {
  const d = design('correct/sql-cache-aside', (files) => ({
    ...files,
    'link_server.py': files['link_server.py']
      .replace('return cache.get(code)', 'return cache.hgetall(code).get("v")')
      .replace(/        cache\.set\(code, (json\.dumps\(\{.*?\}\)),\n\s+ex=ttl\)\n/, '        cache.hset(code, "v", $1)\n        cache.expire(code, ttl)\n'),
  }))
  assert.match(d.files['link_server.py'], /cache\.expire\(code, ttl\)/)
  const [cache] = (await measured(d)).caches
  assert.strictEqual(cache.ttlSeconds, 86400)
  assert.ok(cache.entryBytes > 500, `${cache.entryBytes}`)
})

// Why (#210): a success that uses up its record (a garage exit) or needs a certain form of path value could not be measured, so every right design failed
test('a sample request can bring its own set-up and path values; the set-up is sent, not measured', async () => {
  const YAML = require('yaml')
  const fs = require('node:fs')
  const path = require('node:path')
  const { buildWorkload, burstSteps } = require('../judge2/lld/meter/workload')
  const root = path.join(__dirname, '../../content/problems2/url-shortener')
  const read = (file) => YAML.parse(fs.readFileSync(path.join(root, file), 'utf8'))
  const lld = read('lld/lld.yaml')
  const create = lld.sample_workload.endpoints['POST /links'][0]
  lld.sample_workload.endpoints['GET /links/{code}'] = [{ before: [{ send: 'POST /links', body: create.body, keep: ['code'] }] }]
  const own = buildWorkload(read('problem.yaml'), lld)
  const opens = own.steps.map((s, i) => [s, i]).filter(([s]) => s.mark && s.mark.endpoint === 'GET /links/{code}')
  const made = new Set(own.steps.flatMap((s) => (s.captures || []).map((c) => c.name)))
  const codes = opens.map(([s]) => s.send.path)
  // each open has a link of its own (sent twice, for a miss and a hit), made by an unmarked request before it
  assert.strictEqual(new Set(codes).size, codes.length / 2)
  for (const code of codes) assert.ok(made.has(code.replace('/links/$', '')), code)
  assert.ok(own.steps.filter((s) => s.captures).every((s) => !s.mark))

  const d = design('correct/sql-unique-catch')
  const costs = await measured(d, own)
  const plain = await measured(d)
  const open = (c) => endpoint(c, 'GET /links/{code}')
  assert.strictEqual(open(costs).failed, 0)
  assert.strictEqual(open(costs).samples, open(plain).samples)
  // the set-up's writes belong to nobody's cost
  // why without the bytes: the later request numbers are a digit longer
  const calls = (c) => open(c).calls.map(({ bytes, ...rest }) => rest)
  assert.deepStrictEqual(calls(costs), calls(plain))

  // in a batch run the set-up is made with the records, so the batch holds the requests alone
  const burst = burstSteps(own, [{ name: 'GET /links/{code}', template: 0, count: 5 }], 2)
  assert.strictEqual(burst.sends.length, 5)
  assert.strictEqual(burst.setup.filter((s) => s.send).length, 2 + 5)

  lld.sample_workload.endpoints['GET /links/{code}'] = [{ paths: { code: 'name{n}' } }]
  const written = buildWorkload(read('problem.yaml'), lld).steps.filter((s) => s.mark && s.send.method === 'GET')
  assert.ok(written.length && written.every((s) => /^\/links\/name\d+$/.test(s.send.path)))

  // a written path value wins over the record's group, and a set-up request is in the same group as its request
  lld.sample_workload.record = { send: 'POST /teams/{team}/links', body: create.body, paths: { team: 'team{n}' }, keep: ['code'] }
  lld.sample_workload.endpoints['GET /links/{code}'] = [{ before: [{ send: 'POST /teams/{team}/links', body: create.body, keep: ['code'] }] }]
  const grouped = buildWorkload(read('problem.yaml'), lld).steps.filter((s) => s.send && s.send.path.startsWith('/teams/')).map((s) => s.send.path)
  assert.ok(grouped.includes('/teams/team0/links') && grouped.includes('/teams/team-0/links'))
  assert.ok(!grouped.some((p) => p.includes('{')))
})

// Why: a data pipeline's `write` is no message; its calls are shared over the records its window holds, not dropped
test('a pipeline\'s write calls are shared over the records of its window', () => {
  const { consumerCalls } = require('../judge2/lld/meter/costs')
  const hop = (part, operation, causes) => ({ part, operation, ...(causes ? { detail: { meter: { causes } } } : {}) })
  const traces = [{ hops: [hop('job', 'transform', ['r1']), hop('out', 'INCR')] }, { hops: [hop('job', 'transform', ['r2']), hop('out', 'INCR')] }, { hops: [hop('job', 'write', ['r1', 'r2']), hop('out', 'SET')] }]
  const [reader] = consumerCalls(traces, { job: 'data-pipeline', out: 'cache' })
  assert.deepStrictEqual(reader.calls.map((c) => [c.operation, c.count]), [['INCR', 1], ['SET', 0.5]])
})

// Why: the batch runs count the same way: the write runs no message, and only the share of the asked requests is counted
test('a batch run counts a pipeline\'s window write once, as a share of its records', () => {
  const { workOf } = require('../judge2/lld/meter/batches')
  const hop = (part, operation, causes) => ({ part, operation, reader: 'job', start_ms: 0, end_ms: 1, detail: { meter: { causes } } })
  const deliveries = [{ hops: [hop('job', 'transform', ['r1']), hop('job', 'transform', ['r2']), hop('job', 'write', ['r1', 'r2']), hop('out', 'SET', ['r1', 'r2'])] }]
  const work = workOf(deliveries, { part: 'job', source: 'events' }, new Set(['r1']), { job: 'data-pipeline', out: 'cache' })
  assert.deepStrictEqual([work.messages, work.rows.map((r) => [r.operation, r.count])], [1, [['SET', 0.5]]])
})
