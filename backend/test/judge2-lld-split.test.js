// tests: the rules that let honest split designs pass (servers behind one balancer, stores and caches split by key) must
// not let a weak design pass. Each rule has a weak design that must fail and an honest one that must keep passing.
const { test, before } = require('node:test')
const assert = require('node:assert')
const path = require('node:path')

const { getPythonRuntime, loadLatencyTable } = require('./judge2LldKit')
const { loadDesigns } = require('../judge2/lld/calibrate/designs')
const { loadSuite } = require('../judge2/lld/runner/suite')
const { buildDesign } = require('../judge2/lld/build/build')
const { measure } = require('../judge2/lld/meter/meter')
const { shapeProblems } = require('../judge2/lld/meter/shape')
const { goalsOf } = require('../judge2/lld/engine/goals')
const { engineDesign } = require('../judge2/lld/engine/design')
const { evaluate } = require('../judge2/lld/engine/steady')

before(async () => { await getPythonRuntime() })

// Hand-written costs, so each number can be worked out from capacity.yaml (as in judge2-lld-engine.test.js)
const row = (part, operation, count = 1) => ({ part, operation, count, bytes: 500 })
const server = (name, arrows = [], copies = 2) => ({ name, kind: 'server', sizes: { copies }, settings: {}, arrows })
// Why the statements: two databases with the same schema are the two halves of a split
const database = (name, schema = 'CREATE TABLE t (id text PRIMARY KEY)') => ({ name, kind: 'sql-database', sizes: {}, settings: {}, arrows: [], statements: [{ text: schema }] })
const balancer = (rules, arrows) => ({ name: 'lb', kind: 'load-balancer', sizes: { nodes: 2 }, settings: {}, arrows, config: { load_balancer: { rules } } })
const endpoint = (name, share, calls, met) => ({ endpoint: name, share, calls, after: [], cache: null, ...(met ? { met } : {}) })
const costsOf = (...endpoints) => ({ endpoints, background: [], caches: [], consumers: [], queries: [] })
const goals = (peakRps, ...reads) => ({ peakRps, records: 1000, skew: { topFraction: 0.01, topShare: 0.9 }, reads: new Set(reads), maxErrorRate: 0.01 })
const pool = (result, part, name) => result.pools.find((p) => p.part === part && p.pool === name)
// One entry of `met`: the calls one request made, and `keys` distinct requests (numbered from `from`) that made them
const met = (calls, keys, from = 0) => ({ calls: calls.map((c) => c.split(' ')), keys: Array.from({ length: keys }, (_, i) => from + i) })

// ---- servers behind one balancer -------------------------------------------------------------------------------

// Two servers, of which `rules` says who takes what; 9 requests in 10 are POSTs
function behind(rules, posts) {
  const design = engineDesign([balancer(rules, ['s1', 's2']), server('s1'), server('s2')])
  const costs = costsOf(endpoint('GET /x', 0.1, [row('lb', 'GET'), row('s1', 'GET', 0.5), row('s2', 'GET', 0.5)]), endpoint('POST /x', 0.9, [row('lb', 'POST'), ...posts]))
  return evaluate(design, costs, goals(3000, 'GET /x'))
}

// Why: the GET rule's two servers once took the POSTs too, so the one server that gets them looked half as full
test('a server list shares only the requests of the rule that names it', () => {
  const rules = [{ match: { method: 'GET' }, forward_to: ['s1', 's2'] }, { forward_to: 's1' }]
  const result = behind(rules, [row('s1', 'POST')])
  // Why: 2700 POSTs and half the 300 GETs on s1's 2 copies of 1000 a second
  assert.strictEqual(pool(result, 's1', 'all').busy, 1.425)
  assert.strictEqual(pool(result, 's2', 'all').busy, 0.075)
  assert.ok(result.errorRate > 0.01, `${result.errorRate}`)
})

test('a server list still shares the requests its rule takes, however the sample fell', () => {
  const result = behind([{ match: { path: '/x' }, forward_to: ['s1', 's2'] }], [row('s1', 'POST')])
  assert.deepStrictEqual([pool(result, 's1', 'all').busy, pool(result, 's2', 'all').busy], [0.75, 0.75])
  assert.strictEqual(result.errorRate, 0)
})

// Why: a server the balancer never sends to (no health check it passes, or no copy to send to) was given its share of
// the load all the same, which took it off the server that carries it
test('a server in the list that no request reaches takes no share', () => {
  const design = engineDesign([balancer([{ forward_to: ['s1', 's2'] }], ['s1', 's2']), server('s1'), server('s2')])
  const costs = costsOf(endpoint('POST /x', 1, [row('lb', 'POST'), row('s1', 'POST')], [met(['lb POST', 's1 POST'], 12)]))
  const result = evaluate(design, costs, goals(3000))
  assert.strictEqual(pool(result, 's1', 'all').busy, 1.5)
  assert.strictEqual(pool(result, 's2', 'all'), undefined)
})

// ---- stores split by key ---------------------------------------------------------------------------------------

const STORES = [server('api', ['db1', 'db2'], 8), database('db1'), database('db2')]
// 3000 creates a second, `first` of them on db1, seen in a sample of 20 requests with `keys` distinct ones on each
function splitWrites(first, keys) {
  const calls = [row('api', 'POST'), row('db1', 'INSERT', first), row('db2', 'INSERT', 1 - first)]
  const sets = [met(['api POST', 'db1 INSERT'], keys[0]), met(['api POST', 'db2 INSERT'], keys[1], keys[0])]
  return evaluate(engineDesign(STORES), costsOf(endpoint('POST /x', 1, calls, sets)), goals(3000))
}

// Why: any two stores that each got one call were billed half each, so a 95 to 5 split passed
test('a split that the sample shows to be uneven is billed as measured', () => {
  const result = splitWrites(0.95, [19, 1])
  // Why: 2850 of the 3000 writes against one database's 2000 a second
  assert.strictEqual(pool(result, 'db1', 'write').busy, 1.425)
  assert.ok(result.errorRate > 0.01, `${result.errorRate}`)
})

// Why: 6 of 10 keys on one store is what a fair split often gives; and calls for one much-asked key are no skew
test('a split within the noise of the sample is billed evenly', () => {
  for (const [first, keys] of [[0.6, [6, 4]], [0.9, [11, 9]]]) {
    const result = splitWrites(first, keys)
    assert.deepStrictEqual([pool(result, 'db1', 'write').busy, pool(result, 'db2', 'write').busy], [0.75, 0.75], `${first}`)
  }
})

// Why: an empty twin asked for nothing useful on every request would otherwise take half of the other's load
test('a call every request makes on each twin is no split and stays as measured', () => {
  const calls = [row('api', 'GET'), row('db1', 'SELECT', 8), row('db2', 'SELECT', 2)]
  const sets = [met(['api GET', 'db1 SELECT', 'db2 SELECT'], 10)]
  const result = evaluate(engineDesign(STORES), costsOf(endpoint('GET /x', 1, calls, sets)), goals(1500, 'GET /x'))
  assert.deepStrictEqual([pool(result, 'db1', 'read').busy, pool(result, 'db2', 'read').busy], [1.5, 0.375])
})

// ---- the much-read key on twin stores --------------------------------------------------------------------------

// Each open counts a view in the row of the thing opened; `sets` says which store a request meets
function viewCounts(peakRps, calls, sets) {
  const costs = costsOf(endpoint('GET /x', 1, [row('api', 'GET'), ...calls], sets))
  return evaluate(engineDesign(STORES), costs, goals(peakRps, 'GET /x'), { hotShare: 0.1 })
}
const HALVES = [[row('db1', 'UPDATE', 0.5), row('db2', 'UPDATE', 0.5)], [met(['api GET', 'db1 UPDATE'], 10), met(['api GET', 'db2 UPDATE'], 10, 10)]]

// Why: the hot key's calls were divided among the twins, so splitting the data seemed to split one row too
test('one key of a split lives on one store: its row takes every one of its changes', () => {
  const result = viewCounts(3500, ...HALVES)
  // Why: 350 changes a second of one row that takes 333
  assert.strictEqual(pool(result, 'db1', 'row').demand, 350)
  assert.ok(pool(result, 'db2', 'row').busy > 1)
  // Why: the store that holds the key has its half of the 3500, and the other store's half of the 350 as well
  assert.strictEqual(pool(result, 'db1', 'write').hot.demand, 1925)
})

test('a split design within its row limit passes, and a change copied to both stores counts once on each', () => {
  assert.ok(viewCounts(3000, ...HALVES).pools.every((p) => p.busy <= 1))
  const copied = viewCounts(1800, [row('db1', 'UPDATE'), row('db2', 'UPDATE')], [met(['api GET', 'db1 UPDATE', 'db2 UPDATE'], 12)])
  assert.deepStrictEqual([pool(copied, 'db1', 'row').demand, pool(copied, 'db2', 'row').demand], [180, 180])
  assert.ok(copied.pools.every((p) => p.busy <= 1))
})

// Why: one request in twelve that asked both stores once stopped the gathering, and the hot row was divided again
test('a few calls on both stores do not divide the much-read key', () => {
  const calls = [row('db1', 'UPDATE', 7 / 12), row('db2', 'UPDATE', 6 / 12)]
  const sets = [met(['api GET', 'db1 UPDATE'], 6), met(['api GET', 'db2 UPDATE'], 5, 6), met(['api GET', 'db1 UPDATE', 'db2 UPDATE'], 1, 11)]
  const result = viewCounts(3300, calls, sets)
  // Why: 330 changes a second of the hot row, and the one request in twelve that writes both on top: 357.5 of 333
  assert.ok(pool(result, 'db1', 'row').busy > 1, `${pool(result, 'db1', 'row').demand}`)
})

// Why: an empty database with the same schema, asked for one key in twelve, is no half of a split
test('a twin that gets a stray request takes no half of the load', () => {
  assert.strictEqual(pool(splitWrites(11 / 12, [11, 1]), 'db1', 'write').busy, 1.375)
})

// ---- the latency of a split --------------------------------------------------------------------------------------

// The 99th percentile of POSTs making `calls`, on two stores of one schema or of two different ones
function p99(calls, sets, { twins = true, peakRps = 3000 } = {}) {
  const stores = [STORES[0], database('db1'), database('db2', twins ? undefined : 'CREATE TABLE u (id text PRIMARY KEY)')]
  const costs = costsOf(endpoint('POST /x', 1, [row('api', 'POST'), ...calls], sets))
  return evaluate(engineDesign(stores), costs, goals(peakRps)).endpoints[0].p99
}

// Why: the two stores shared one queue of the latency, so a request that wrote both waited at only one of them
test('a request that writes both twins waits at each', () => {
  const calls = [row('db1', 'INSERT'), row('db2', 'INSERT')]
  const sets = [met(['api POST', 'db1 INSERT', 'db2 INSERT'], 12)]
  const both = p99(calls, sets, { peakRps: 1800 })
  assert.strictEqual(both, p99(calls, sets, { peakRps: 1800, twins: false }))
  assert.ok(both > p99(calls, [met(['api POST', 'db1 INSERT'], 6), met(['api POST', 'db2 INSERT'], 6, 6)], { peakRps: 1800 }))
})

// Why: the queue of a set was one for reads and writes, so only the longer of the two waits was kept
test('a request that reads and writes its own twin waits twice, and one that meets one twin only once', () => {
  // Why 5 reads: at these loads both the reads' pool and the writes' make a request wait, so a lost wait shows
  const [calls, sets] = [[row('db1', 'SELECT', 2.5), row('db1', 'INSERT', 0.5), row('db2', 'SELECT', 2.5), row('db2', 'INSERT', 0.5)],
    [met(['api POST', 'db1 SELECT', 'db1 INSERT'], 6), met(['api POST', 'db2 SELECT', 'db2 INSERT'], 6, 6)]]
  // Why: the same requests on one store that carries half of them wait at its reads and at its writes
  const one = p99([row('db1', 'SELECT', 5), row('db1', 'INSERT')], [met(['api POST', 'db1 SELECT', 'db1 INSERT'], 12)], { peakRps: 1500, twins: false })
  const split = p99(calls, sets)
  // Why the server's own wait apart: it is at twice the load in the split design
  const server = (peakRps) => p99([], undefined, { peakRps })
  assert.ok(Math.abs((split - server(3000)) - (one - server(1500))) < 1e-9, `${split} ${one}`)
})

// ---- two caches ------------------------------------------------------------------------------------------------

const ROOT = path.join(__dirname, '../../content/problems2')
// The paste bin with a second cache: `read` is the server's code that looks in them
async function twoCaches(read) {
  const runtime = await getPythonRuntime()
  const suite = loadSuite('paste-bin')
  const { canvas, files } = loadDesigns('paste-bin', { root: ROOT }).design('correct/sql-cache-aside')
  canvas.parts.push({ id: 'cache_b', kind: 'cache' })
  canvas.arrows.push({ from: 'paste_server', to: 'cache_b' })
  files['cache_b.yaml'] = files['paste_cache.yaml']
  // Why 5 minutes: a middling cache (about half the opens hit), so billing the misses of the misses halves the load
  files['paste_server.py'] = files['paste_server.py']
    .replace('cache = redis("paste_cache")', 'caches = [redis("paste_cache"), redis("cache_b")]')
    .replace('CACHE_SECONDS = 24 * 60 * 60', 'CACHE_SECONDS = 5 * 60')
    .replace(/def cached\(paste_id\):[\s\S]*?(?=@router\.get)/, read)
  const latency = loadLatencyTable()
  const built = await buildDesign({ canvas, files, problem: suite.problem, runtime, latency, seed: suite.seed })
  assert.deepStrictEqual(built.errors, [])
  const sources = Object.fromEntries(Object.entries(built.workspace.python).map(([p, m]) => [p, m.source]))
  const setup = { seed: suite.seed, files: sources, parts: built.parts, latency, frontdoor: built.frontdoor, limits: suite.limits }
  const [{ workload }] = suite.tests.find((t) => t.id === 'L-G14').runs
  const out = measure({ runtime, setup, workload })
  assert.strictEqual(out.ok, true, out.reason)
  assert.deepStrictEqual(shapeProblems(out.costs), [])
  return { costs: out.costs, design: engineDesign(built.parts), goals: goalsOf(suite.problem, workload) }
}
const readsPerOpen = (costs) => costs.endpoints[0].calls.find((r) => r.part === 'pastes_db' && r.operation === 'SELECT').count

// Each paste is looked for in the one cache its id names
const BY_KEY = `def cached(paste_id):
    return caches[sum(paste_id.encode()) % 2].get(paste_id)


def keep(paste_id, text):
    caches[sum(paste_id.encode()) % 2].set(paste_id, text, ex=CACHE_SECONDS)


`
// Each paste is looked for in one cache and then in the other
const IN_TURN = `def cached(paste_id):
    hit = caches[0].get(paste_id)
    if hit is None:
        hit = caches[1].get(paste_id)
        if hit is not None:
            caches[0].set(paste_id, hit, ex=CACHE_SECONDS)
    return hit


def keep(paste_id, text):
    for cache in caches:
        cache.set(paste_id, text, ex=CACHE_SECONDS)


`

// Why: two caches split by key were priced one behind the other, so the database got the misses of the misses
test('caches that split the keys each miss on their own: the database takes every miss', async () => {
  const { costs, design, goals: held } = await twoCaches(BY_KEY)
  const [a, b] = ['paste_cache', 'cache_b'].map((part) => costs.caches.find((c) => c.part === part))
  // Why: each cache is asked for its own keys' opens only, and no open asks both
  assert.ok(Math.abs(a.readsPerSecond + b.readsPerSecond - held.peakRps * costs.endpoints[0].share) < 1, JSON.stringify(costs.caches))
  const misses = 1 - Math.max(a.hitRatio, b.hitRatio)
  assert.ok(readsPerOpen(costs) >= misses - 1e-9, `${readsPerOpen(costs)} ${misses}`)
  // The busy share of the database at the peak where the misses of one cache alone are `busy` of what it can take
  const at = (busy) => {
    // Why 3 instances of 8000 reads a second: the design's drawing (a primary and 2 replicas)
    const peakRps = (busy * 3 * 8000) / (costs.endpoints[0].share * misses)
    return pool(evaluate(design, costs, { ...held, peakRps }), 'pastes_db', 'read').busy
  }
  assert.ok(at(1.2) > 1, `${at(1.2)}`)
  assert.ok(at(0.5) < 1, `${at(0.5)}`)
})

// Why: one cache behind another is asked only for what the first missed, and the database only for what both missed
test('caches one behind the other still shelter the database twice', async () => {
  const { costs } = await twoCaches(IN_TURN)
  const [a, b] = ['paste_cache', 'cache_b'].map((part) => costs.caches.find((c) => c.part === part))
  assert.ok(b.readsPerSecond < a.readsPerSecond, JSON.stringify(costs.caches))
  assert.ok(Math.abs(readsPerOpen(costs) - (1 - a.hitRatio) * (1 - b.hitRatio)) < 1e-9, `${readsPerOpen(costs)} ${JSON.stringify(costs.caches)}`)
})
