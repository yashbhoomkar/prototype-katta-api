// tests: what SQL transactions and large statements cost (plan phase L17, 23-LLD-JUDGE-PLAN.md section 14.4). Each rule
// has a weak code that the engine finds over its limit and an honest one that stays under it, measured from the
// reader's own code.
const { test, before } = require('node:test')
const assert = require('node:assert')

const { getPythonRuntime, sqlPart, cachePart, loadLatencyTable } = require('./judge2LldKit')
const { loadSuite } = require('../judge2/lld/runner/suite')
const { measure } = require('../judge2/lld/meter/meter')
const { shapeProblems } = require('../judge2/lld/meter/shape')
const { engineDesign } = require('../judge2/lld/engine/design')
const { evaluate } = require('../judge2/lld/engine/steady')
const { overload } = require('../judge2/lld/engine/explain')

let runtime
before(async () => { runtime = await getPythonRuntime() })

const LATENCY = loadLatencyTable()
// Why these tables: one much-read row with a counter, and a table of many small rows to rewrite
const SCHEMA = `CREATE TABLE shows (id INTEGER PRIMARY KEY, seen INTEGER NOT NULL DEFAULT 0);
CREATE TABLE words (id SERIAL PRIMARY KEY, word TEXT NOT NULL);`
const HEAD = `import time
from katta import APIRouter, redis, sql
router = APIRouter()
db = sql("main_db")
cache = redis("main_cache")
@router.post("/shows")
def setup():
    db.execute("INSERT INTO shows (id) VALUES (1) ON CONFLICT (id) DO NOTHING")
@router.get("/shows")
`
const ENDPOINT = 'GET /shows'
// Why through main.py: the meter samples requests, so the reader code is one server's handlers
const endpointOf = (method) => ({ title: `${method} shows`, method, path: '/shows', called_by: ['user'], request: {}, response: { status: 200 } })
const FRONTDOOR = { endpoints: [endpointOf('POST'), endpointOf('GET')], callers: { user: { enter: 'app_server' } }, caller_names: { user: 'User' } }
const SPECS = [{ name: 'app_server', kind: 'server', copies: 1, file: 'app_server.py' }, sqlPart('main_db', SCHEMA), cachePart('main_cache')]

// The costs of one request answered by `handle` of `body`, as the meter measures them.
function costsOf(body) {
  const send = (method) => ({ method, path: '/shows' })
  const steps = [{ send: send('POST') }]
  // Why a few: every sample does the same, and the average of a few is the average of many
  for (let i = 0; i < 3; i++) steps.push({ send: send('GET'), mark: { endpoint: ENDPOINT } })
  const out = measure({
    runtime, smallTableRows: 1000,
    setup: { seed: 1, files: { 'app_server.py': HEAD + body }, parts: SPECS, latency: LATENCY, frontdoor: FRONTDOOR, limits: loadSuite('url-shortener').limits },
    workload: { seed: 1, steps, endpoints: [{ name: ENDPOINT, share: 1 }], peakRps: 100, records: 1000, recordsToday: 1000, standIn: null, skew: { topFraction: 0.01, topShare: 0.5 } },
  })
  assert.strictEqual(out.ok, true, out.reason)
  assert.strictEqual(out.failure, null)
  // Why the sleeps left out of the check: their row is a time and no part, so it has no kind
  const parts = (rows) => rows.filter((r) => r.part !== 'time.sleep')
  assert.deepStrictEqual(shapeProblems({ ...out.costs, endpoints: out.costs.endpoints.map((e) => ({ ...e, calls: parts(e.calls), after: parts(e.after) })) }), [])
  return out.costs
}

// The design at `rps` requests a second; `hotShare` of them ask for one much-read key.
function judged(costs, rps, { hotShare = 0, specs = SPECS } = {}) {
  const design = engineDesign(specs.map((s) => ({ sizes: {}, settings: {}, arrows: [], ...s })))
  const goals = { peakRps: rps, reads: new Set([ENDPOINT]), skew: { topFraction: 0.01, topShare: 0.5 } }
  const result = evaluate(design, costs, goals, { hotShare })
  const pool = (name) => result.pools.find((p) => p.part === 'main_db' && p.pool === name)
  return { design, result, pool, busy: (name) => (pool(name) ? pool(name).busy : 0) }
}
// Why: only the database's rows of the one sampled endpoint are what each rule changes
const rows = (costs) => costs.endpoints[0].calls.filter((r) => r.part === 'main_db')
const row = (costs, operation) => rows(costs).find((r) => r.operation === operation)
// Why not strictEqual: sums of 0.4 and averages are not exact in floating point
const close = (actual, expected, what) => assert.ok(Math.abs(actual - expected) < 1e-6, `${what}: ${actual}, not ${expected}`)

// ---- a row held from its first lock to the commit -------------------------------------------------------------------
const BUMP = 'db.execute("UPDATE shows SET seen = seen + 1 WHERE id = 1")'
const handle = (lines) => `def handle():\n${lines.map((l) => `    ${l}`).join('\n')}\n`
const SINGLE = handle([BUMP])
// Why 50 ms of sleep: it stands for slow work done while the row is locked
const HELD = handle(['with db.transaction():', `    ${BUMP}`, '    time.sleep(0.05)'])
const WORK_FIRST = handle(['with db.transaction():', '    time.sleep(0.05)', `    ${BUMP}`])
// Why 1,000 a second with a tenth on one key: 100 changes of one row a second, a third of what one UPDATE allows
const HOT = { rps: 1000, hotShare: 0.1 }

test('a single UPDATE of a much-read row keeps its limit of one commit at a time', () => {
  const { pool } = judged(costsOf(SINGLE), HOT.rps, HOT)
  close(pool('row').capacity, 1000 / 3, 'changes a second')
  assert.strictEqual(pool('row').heldMs, undefined)
  assert.ok(pool('row').busy < 1)
})

test('a transaction that keeps the row locked over slow work fails; the same work before the lock passes', () => {
  const weak = judged(costsOf(HELD), HOT.rps, HOT)
  // Why 54 ms: the UPDATE's round trip (1), the sleep (50) and the commit (3)
  close(weak.pool('row').heldMs, 54, 'held')
  close(weak.pool('row').capacity, 1000 / 54, 'changes a second')
  assert.ok(weak.busy('row') > 1)
  const honest = judged(costsOf(WORK_FIRST), HOT.rps, HOT)
  close(honest.pool('row').heldMs, 4, 'held')
  assert.ok(honest.busy('row') < 1)
})

test('a call to another part inside the transaction is part of the hold', () => {
  const inside = costsOf(handle(['with db.transaction():', `    ${BUMP}`, ...Array(10).fill('    cache.get("k")')]))
  const after = costsOf(handle(['with db.transaction():', `    ${BUMP}`, ...Array(10).fill('cache.get("k")')]))
  assert.ok(judged(inside, HOT.rps, HOT).pool('row').heldMs > judged(after, HOT.rps, HOT).pool('row').heldMs + 4)
})

test('FOR UPDATE holds the row as a change does, and only the primary takes it', () => {
  const costs = costsOf(handle(['with db.transaction():', '    db.execute("SELECT seen FROM shows WHERE id = 1 FOR UPDATE")', '    time.sleep(0.05)']))
  assert.deepStrictEqual([row(costs, 'SELECT FOR UPDATE in transaction').units, row(costs, 'SELECT FOR UPDATE in transaction').holds], [0.25, 1])
  // Why replicas: they must not take a lock's load off the primary
  const replicated = [SPECS[0], { ...SPECS[1], sizes: { replicas: 3 } }, SPECS[2]]
  const { pool, busy } = judged(costs, HOT.rps, { ...HOT, specs: replicated })
  // Why: only the BEGIN is left for the replicas; the lock is 0.25 of a write, beside the COMMIT
  close(pool('read').demand, 1000, 'BEGIN alone')
  close(pool('write').demand, 1250, 'the lock and the commit')
  assert.ok(busy('row') > 1)
  close(pool('write').capacity, 2000, 'the primary alone')
})

test('a FOR UPDATE on its own is released at once', () => {
  const costs = costsOf(handle(['db.execute("SELECT seen FROM shows WHERE id = 1 FOR UPDATE")']))
  assert.strictEqual(row(costs, 'SELECT FOR UPDATE').units, 0.25)
  assert.ok(judged(costs, HOT.rps, HOT).busy('row') < 1)
})

test('an UPDATE that changes no row locks nothing in a transaction', () => {
  const costs = costsOf(handle(['with db.transaction():', '    db.execute("UPDATE shows SET seen = 0 WHERE id = 99")', '    time.sleep(0.05)']))
  assert.strictEqual(judged(costs, HOT.rps, HOT).pool('row'), undefined)
})

test('a transaction that only reads stays on the replicas', () => {
  const costs = costsOf(handle(['with db.transaction():', '    db.execute("SELECT seen FROM shows WHERE id = 1")']))
  assert.ok(row(costs, 'SELECT') && !row(costs, 'SELECT in transaction'))
})

// Why: PostgreSQL flushes no log for a transaction that changed and locked nothing, so its COMMIT is no write
test('the COMMIT of a transaction that only reads is a read: no write load', () => {
  const costs = costsOf(handle(['with db.transaction():', '    db.execute("SELECT seen FROM shows WHERE id = 1")']))
  assert.ok(row(costs, 'COMMIT read only') && !row(costs, 'COMMIT'))
  const { design, pool } = judged(costs, 500)
  assert.strictEqual(design.parts.get('main_db').model.pool('COMMIT read only'), 'read')
  assert.strictEqual(pool('write'), undefined)
})

test('the COMMIT of a transaction that changed or locked a row stays a write', () => {
  for (const line of [BUMP, 'db.execute("SELECT seen FROM shows WHERE id = 1 FOR UPDATE")']) {
    const costs = costsOf(handle(['with db.transaction():', `    ${line}`]))
    assert.ok(row(costs, 'COMMIT') && !row(costs, 'COMMIT read only'), line)
    assert.ok(judged(costs, 500).pool('write').demand >= 500, line)
  }
})

test('a locked row is said in plain words, with the line that locks it', () => {
  const costs = costsOf(HELD)
  const { design, result, pool } = judged(costs, HOT.rps, HOT)
  const message = overload(design, costs, result, pool('row'))
  assert.match(message, /held through a long transaction: about 54 ms from the first lock to the commit/)
  assert.match(message, /app_server\.py line/)
})

// ---- one commit for a transaction -----------------------------------------------------------------------------------
const ADD = (n) => `db.execute("INSERT INTO words (word) VALUES (%s)", ("w${n}",))`
const FIVE = [1, 2, 3, 4, 5].map(ADD)
const EACH_COMMITS = handle(FIVE)
const ONE_COMMIT = handle(['with db.transaction():', ...FIVE.map((l) => `    ${l}`)])

test('statements in a transaction share one commit: five inserts each on their own fail where one transaction passes', () => {
  // Why 500 a second: 2,500 commits against 2,000 one by one; together 500 x (1 commit + 5 rows x 0.4) = 1,500
  const weak = judged(costsOf(EACH_COMMITS), 500)
  close(weak.pool('write').demand, 2500, 'one by one')
  assert.ok(weak.busy('write') > 1)
  const costs = costsOf(ONE_COMMIT)
  const honest = judged(costs, 500)
  close(honest.pool('write').demand, 1500, 'together')
  assert.ok(honest.busy('write') < 1)
  // Why: the COMMIT is a write on the primary, the BEGIN costs a read
  assert.strictEqual(row(costs, 'COMMIT').units, undefined)
  assert.strictEqual(honest.design.parts.get('main_db').model.pool('COMMIT'), 'write')
  assert.strictEqual(honest.design.parts.get('main_db').model.pool('BEGIN'), 'read')
})

// ---- rows changed ---------------------------------------------------------------------------------------------------
const MANY = (n) => `db.execute("INSERT INTO words (word) VALUES " + ", ".join(["(%s)"] * ${n}), ["w"] * ${n})`
const REWRITE = handle([MANY(200)])
const CHANGED = handle([MANY(2)])

test('one statement is priced by the rows it changes: rewriting 200 rows fails where changing 2 passes', () => {
  const costs = costsOf(REWRITE)
  close(row(costs, 'INSERT').units, 1 + 199 * 0.4, 'units of 200 rows')
  assert.strictEqual(row(costs, 'INSERT').count, 1)
  const weak = judged(costs, 80)
  assert.ok(weak.busy('write') > 1)
  assert.match(overload(weak.design, costs, weak.result, weak.pool('write')), /A statement there changes about 200 rows/)
  assert.ok(judged(costsOf(CHANGED), 80).busy('write') < 1)
})

test('many rows deleted cost as many rows inserted, and a one-row write keeps its price', () => {
  const costs = costsOf(handle([MANY(10), 'db.execute("DELETE FROM words")', ADD(1)]))
  // Why at least: the table may also hold the rows earlier samples left
  assert.ok(row(costs, 'DELETE').units >= 1 + 9 * 0.4)
  const one = costsOf(handle([ADD(1)]))
  assert.strictEqual(row(one, 'INSERT').units, undefined)
})
