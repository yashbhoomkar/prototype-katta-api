// tests: the bytes a second of a load balancer and a cache node. All numbers are worked out by hand on the tiny problem (900 reads
// and 100 writes a second, test/judge2-hld-kit.js); traffic is scaled up where a node's network has to fill.
// Why: with big answers these two are full long before their requests a second say so.
const { test } = require('node:test')
const assert = require('node:assert')
const { analyseLoad, runSteady } = require('../judge2/hld/engine/steady')
const { runTimeline } = require('../judge2/hld/engine/timeline')
const { FAULTS } = require('../judge2/hld/faults')
const underBusy = require('../judge2/hld/checks/underBusy')
const { costsFor } = require('../judge2/hld/costs')
const { tinySpec, client, server, part, arrows, design, inputOf, near } = require('./judge2-hld-kit')

const GET = 'GET /items/{id}'
const POST = 'POST /items'
const drawing = () => design(
  [client('u', 'user'), client('a', 'admin'), part('lb', 'load-balancer'), server('s', 8), part('c', 'cache'), part('db', 'sql-database')],
  arrows(['u', 'lb'], ['a', 'lb'], ['lb', 's'], ['s', 'c'], ['s', 'db'])
)
// Why one helper: each test changes only the sizes of what is read
const spec = (bytes, change) => tinySpec((p, h) => {
  if (bytes) h.costs[GET][2].bytes = bytes
  change?.(p, h)
})
const groupsOf = (s, id, scenario = {}) => analyseLoad(inputOf(s, drawing()), scenario).parts.find((x) => x.part.id === id).groups
const rowsOf = (s, endpoint, id) => costsFor(inputOf(s, drawing()).costs, endpoint).rows.filter((r) => r.part === id)

// Intent: by hand, 900 reads x (99,000 + 1,000 header) bytes plus 100 writes x 1,000 are 90.1 MB/s on a node of 62.5, while
// 1,000 requests a second on 10,000 are only 10 %
test('a balancer is full by bytes while its requests are few', () => {
  const g = groupsOf(spec(99000), 'lb')
  assert.ok(near(g.get('throughput_mb_s').aggBusy, 90.1 / 62.5))
  assert.strictEqual(g.get('requests_per_second').aggBusy, 0.1)
})

// Intent: a cache keeps what the store returned, so its gets and sets move that size. By hand: 900 gets of 200,000 bytes and, at
// a hit ratio of 0.9, 90 sets are 198 MB/s = 1.584 Gbps on a node of 0.93, while 1,080 operations on 80,000 are about 1 %
test('a cache is full by bytes while its operations are few', () => {
  const g = groupsOf(spec(200000), 'c')
  assert.ok(near(g.get('network_gbps').aggBusy, 1.728 / 0.93))
  assert.ok(near(g.get('ops_per_second').aggBusy, 1080 / 80000))
})

// Intent: the new limits change nothing for small items
test('small items stay far under both', () => {
  const s = spec(500)
  assert.ok(groupsOf(s, 'lb').get('throughput_mb_s').aggBusy < 0.03)
  assert.ok(groupsOf(s, 'c').get('network_gbps').aggBusy < 0.01)
})

// Intent: a cache row that states its own size wins over the store's, which may count read units rather than bytes
test('a cache row may state the size of its value', () => {
  const s = spec(40960, (p, h) => {
    h.costs[GET][1].bytes = 500
    h.costs[GET][3].bytes = 500
  })
  assert.ok(near(rowsOf(s, GET, 'c').find((r) => r.op === 'bytes').work, (1080 * 500) / 125e6 / 900))
})

// Intent: a hot key's value leaves one node only. 4 cache nodes; by hand all 900 reads are one key of 100,000 bytes, so one node
// sends 0.72 Gbps and the others none of it
test('H-G10: the bytes of a hot key land on one node', () => {
  const d = design([client('u', 'user'), client('a', 'admin'), server('s', 8), part('c', 'cache', { nodes: 4 }), part('db', 'sql-database')], arrows(['u', 's'], ['a', 's'], ['s', 'c'], ['s', 'db']))
  const g = analyseLoad(inputOf(spec(100000), d), { hotKey: { endpoint: GET, share: 1 } }).parts.find((x) => x.part.id === 'c').groups.get('network_gbps')
  assert.ok(near(g.hotUnit.demand, 0.72))
  assert.ok(g.hotUnit.busy > 3 * g.aggBusy)
})

// Intent: a delete names a key and moves no value
test('a cache delete moves no bytes', () => {
  const s = spec(100000, (p, h) => { h.costs[POST].push({ role: 'cache', op: 'delete', count: 1 }) })
  assert.deepStrictEqual(rowsOf(s, POST, 'c').map((r) => r.op), ['delete'])
})

// Intent: the timeline moves the same bytes as the steady engine, and an emptied cache is filled again by its sets. By hand: warm,
// 900 gets and 180 sets of 100,000 bytes are 0.864 Gbps; just emptied, 900 sets as well make 1.44
test('H-G16: the timeline carries the bytes of an emptied cache', () => {
  const r = runTimeline(inputOf(spec(100000), drawing()), { faults: [{ fault: 'flush', at: 5 }] }, { faults: FAULTS, retry: { max: 0 } })
  const net = r.parts.find((p) => p.id === 'c').groups.find((g) => g.limit === 'network_gbps')
  assert.ok(near(net.demand[0], 0.864), String(net.demand[0]))
  assert.ok(net.demand.some((d) => near(d, 1.44, 0.01)), String(Math.max(...net.demand)))
})

// Intent: the reader is told it is bandwidth, how far over, and what the limit is
test('the message names bandwidth in plain words', () => {
  const big = inputOf(spec(200000), drawing())
  const { reason } = underBusy.check(runSteady(big, {}))
  assert.match(reason, /c is 186 % busy \(network bytes a second\)/)
  assert.match(reason, /lb is \d+ % busy \(bytes a second\)/)
  assert.match(reason, /the limit is 100 %/)
})
