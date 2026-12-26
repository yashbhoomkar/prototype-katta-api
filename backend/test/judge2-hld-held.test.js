// tests: places in the servers and refused requests (engine/held.js, engine/thin.js), on the tiny problem (900 reads and 100 writes
// a second, test/judge2-hld-kit.js). Why: a slow part must be able to take down what never uses it, and nothing refused may
// keep loading a store, or a design that would recover never does.
const { test } = require('node:test')
const assert = require('node:assert')
const { runSteady } = require('../judge2/hld/engine/steady')
const { runTimeline } = require('../judge2/hld/engine/timeline')
const { FAULTS } = require('../judge2/hld/faults')
const { SOFT_WAIT_MS, callMs } = require('../judge2/hld/engine/held')
const { costsFor } = require('../judge2/hld/costs')
const { tinySpec, client, server, part, arrows, design, inputOf, near } = require('./judge2-hld-kit')

const GET = 'GET /items/{id}'
const POST = 'POST /items'
// Why the creates touch no store here: they are the endpoint that must suffer only through the full servers
// Why uncached reads: all 900 wait for the database, enough to fill 8 servers' places when it is slow
const noStoreCreates = tinySpec((p, h) => {
  h.costs[POST] = h.costs[POST].filter((r) => r.role === 'server')
  h.costs[GET] = [{ role: 'server', op: 'handle', count: 1 }, { role: 'db', op: 'read', count: 1 }]
})
// Why 8 copies: they carry the 1,000 requests a second of the peak
const drawing = (copies = 8) => design(
  [client('u', 'user'), client('a', 'admin'), server('s', copies), part('c', 'cache'), part('db', 'sql-database')],
  arrows(['u', 's'], ['a', 's'], ['s', 'c'], ['s', 'db'])
)
// Why no retries: each test is about one thing, and retries would add their own load
const run = (spec, d, scenario) => runTimeline(inputOf(spec, d), scenario, { faults: FAULTS, retry: { max: 0 } })
const slowDb = (forS) => ({ faults: [{ fault: 'slow', at: 5, params: { part: 'db', factor: 50, ...(forS && { forS }) } }] })
const endpoint = (r, key) => r.endpoints.find((e) => e.key === key)
const partOf = (r, id) => r.parts.find((p) => p.id === id)
const demandOf = (r, id, limit) => partOf(r, id).groups.find((g) => g.limit === limit).demand

// Intent: the cascading failure itself
test('a slow store fills the servers, and an endpoint that never uses it fails too', () => {
  const r = run(noStoreCreates, drawing(), slowDb())
  assert.strictEqual(endpoint(r, POST).errorRate[0], 0)
  assert.ok(endpoint(r, POST).errorRate.at(-1) > 0.1)
  assert.deepStrictEqual([partOf(r, 's').held.full, partOf(r, 's').held.waitingFor], [true, 'db'])
})

// Intent: a queue ends the request, so the same slow write holds no place, and `later` work counts for nothing in the servers
test('the same work behind a queue holds nothing', () => {
  const later = tinySpec((p, h) => {
    h.costs[GET] = h.costs[GET].filter((r) => r.role === 'server')
    h.costs[POST] = [{ role: 'server', op: 'handle', count: 1 }, { role: 'queue', op: 'publish', count: 1 }, { role: 'worker', op: 'process', count: 1, later: true }, { role: 'db', op: 'write', count: 1, later: true }]
  })
  const d = design([client('u', 'user'), client('a', 'admin'), server('s', 8), part('q', 'queue'), part('w', 'worker', { copies: 2 }), part('db', 'sql-database')], arrows(['u', 's'], ['a', 's'], ['s', 'q'], ['q', 'w'], ['w', 'db']))
  const r = run(later, d, slowDb())
  assert.strictEqual(Math.max(...endpoint(r, POST).errorRate), 0)
  assert.strictEqual(partOf(r, 's').held.busy.at(-1), partOf(r, 's').held.busy[0])
})

// Intent: with nothing slow and nothing refused the two engines count the same places
test('at rest both engines use the same places', () => {
  const steady = runSteady(inputOf(noStoreCreates, drawing()), {}).parts.find((p) => p.id === 's')
  assert.ok(near(partOf(run(noStoreCreates, drawing(), {}), 's').held.busy.at(-1), steady.held.busy, 1e-6))
})

// Intent: a passing slowdown leaves nothing behind: no errors and no full places once the store is fast again
test('the servers recover after the slowdown ends', () => {
  const r = run(noStoreCreates, drawing(), slowDb(10))
  assert.ok(Math.max(...endpoint(r, POST).errorRate) > 0)
  assert.strictEqual(endpoint(r, POST).errorRate.at(-1), 0)
  assert.strictEqual(partOf(r, 's').held.busy.at(-1), partOf(r, 's').held.busy[0])
})

// Intent: a server that can take half its requests asks its store for half the calls. By hand: 5,000 reads and writes a second
// on one server of 200
test('a server that refuses requests sends its store only the calls of those it takes', () => {
  const r = run(tinySpec(), drawing(1), { multiplier: 5 })
  const db = demandOf(r, 'db', 'writes_per_second')
  const s = partOf(r, 's').groups.find((g) => g.limit === 'requests_per_second')
  assert.ok(s.capacity.at(-1) < s.demand.at(-1) / 2)
  assert.strictEqual(db[0], 500)
  assert.ok(near(db.at(-1), 500 * (s.capacity.at(-1) / s.demand.at(-1)), 1e-6), String(db.at(-1)))
})

// Intent: a call that fails AT the store did load it, so the store is still asked for all of them. Why 400 copies: enough places
// that the servers never refuse
test('a store is not thinned by its own losses', () => {
  const r = run(tinySpec(), drawing(400), slowDb())
  assert.ok(endpoint(r, POST).errorRate.at(-1) > 0)
  assert.strictEqual(demandOf(r, 'db', 'writes_per_second').at(-1), 100)
})

// Intent: a caller gives up on a cache it can do without, and waits for a store it cannot
test('a slow soft cache read holds a place 250 ms at most, a slow store holds it longer', () => {
  // Why no `set`: only a read is given up on; a write to a slow cache is waited for like any other call
  const reads = tinySpec((p, h) => {
    h.costs[POST] = h.costs[POST].filter((r) => r.role === 'server')
    h.costs[GET] = h.costs[GET].filter((r) => !(r.role === 'cache' && r.op === 'set'))
  })
  const used = (id) => {
    const r = run(reads, drawing(400), { faults: [{ fault: 'slow', at: 5, params: { part: id, factor: 1000 } }] })
    return partOf(r, 's').held.busy.at(-1) * 400 * 200
  }
  // 900 gets a second for at most 250 ms each are 225 places, besides the little the rest takes
  assert.ok(used('c') <= 900 * (SOFT_WAIT_MS / 1000) + 90 * 1 + 50, String(used('c')))
  assert.ok(used('db') > 900 * 0.1 * 1, String(used('db')))
  assert.ok(callMs(false, 1000, 0, 1) > SOFT_WAIT_MS && callMs(true, 1000, 0, 1) === SOFT_WAIT_MS)
})

// Intent: a cache that alone holds the data is not given up on: there is nowhere else to ask
test('a cache read is soft only with a store behind it', () => {
  const soft = (d) => costsFor(inputOf(tinySpec(), d).costs, GET).rows.some((r) => r.softRead === true)
  assert.strictEqual(soft(drawing()), true)
  assert.strictEqual(soft(design([client('u', 'user'), client('a', 'admin'), server('s', 2), part('c', 'cache')], arrows(['u', 's'], ['a', 's'], ['s', 'c']))), false)
})
