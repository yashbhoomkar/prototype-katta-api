// tests: shards on a SQL or document database. The canvas offers "Shards" on both, so the judge must count them: units = shards x
// (1 + replicas), reads served by every node, writes and the other per-primary ceilings once per shard, a lost node costing one shard
// only, a hot key landing on one shard, the data spread over the shards and every node billed. With 1 shard nothing may change.
// The tiny problem with no cache: 900 reads and 100 writes a second at the peak; one SQL node reads 5,000 a second, one primary
// writes 1,000 a second (capacity.yaml).
const { test } = require('node:test')
const assert = require('node:assert')
const fs = require('fs')
const path = require('path')
const YAML = require('yaml')
const L = require('../judge2/hld/load')
const { runSteady, breakingPoint, runTimeline } = require('../judge2/hld/engine')
const { FAULTS } = require('../judge2/hld/faults')
const { computePaths } = require('../judge2/hld/route')
const { computeCosts } = require('../judge2/hld/costs')
const { priceDesign } = require('../judge2/hld/price/cost')
const { buildPriceTable } = require('../judge2/hld/price/table')
const { prepareProblem, judgeDesign } = require('../judge2/hld')
const { capacity, tinyProblem, tinyHld, tinySpec, memoryStore, client, server, part, arrows, design, inputOf, near, BOTH } = require('./judge2-hld-kit')

const GET = 'GET /items/{id}'
const POST = 'POST /items'

// Why one drawing: the database is the only part that can be short, so every number below is the database's
const drawing = (db) => ({
  parts: [client('u', 'user'), client('a', 'admin'), part('lb', 'load-balancer', { nodes: 16 }), server('srv', 600), db],
  arrows: arrows(['u', 'lb'], ['a', 'lb'], ['lb', 'srv'], ['srv', db.id]),
})
const sql = (shards, replicas) => part('db', 'sql-database', { shards, replicas })
const built = (db) => design(drawing(db).parts, drawing(db).arrows)
const input = (db) => inputOf(tinySpec(), built(db))
const dbOf = (report) => report.parts.find((p) => p.id === 'db')
const group = (report, limit) => dbOf(report).groups.find((g) => g.limit === limit)
const endpoint = (report, key) => report.endpoints.find((e) => e.key === key)

// Intent: reads grow with every node, the per-primary ceilings with shards only; 1 shard gives the numbers it gave before
test('shards x (1 + replicas) units; writes and per-primary ceilings are per shard; 1 shard is unchanged', () => {
  const total = (kind, limit, sizes) => L.capacityOf(capacity, kind, limit, sizes).total
  const five = { shards: 5, replicas: 1 }
  assert.deepStrictEqual(
    ['reads_per_second', 'writes_per_second', 'max_connections', 'max_storage_tib', 'max_read_replicas'].map((l) => total('sql_database', l, five)),
    [50000, 5000, 4150, 160, 25],
  )
  assert.deepStrictEqual(['reads_per_second', 'writes_per_second', 'max_collection_size_tib'].map((l) => total('document_store', l, five)), [40000, 4000, 160])
  assert.deepStrictEqual(['reads_per_second', 'writes_per_second', 'max_connections'].map((l) => total('sql_database', l, { replicas: 2 })), [15000, 1000, 830])
  const d = built(sql(5, 1))
  assert.strictEqual(d.parts.find((p) => p.id === 'db').units, 10)
  assert.deepStrictEqual(d.warnings.filter((w) => w.code === 'size_unused'), [])
  assert.strictEqual(built(part('db', 'document-database', { shards: 3, replicas: 2 })).parts.find((p) => p.id === 'db').units, 9)
})

// Intent: the reader who adds shards sees the write ceiling rise, which replicas never do
test('steady: writes scale with shards only, reads with every node', () => {
  const at20 = (db) => runSteady(input(db), { multiplier: 20 })
  const one = at20(sql(1, 1))
  const five = at20(sql(5, 1))
  // reads and writes share a node, so both limits show the sum: 2 + 1.8 with one shard, 0.4 + 0.36 with five
  assert.ok(near(group(one, 'writes_per_second').nodeShare, 2) && near(group(one, 'reads_per_second').nodeShare, 1.8) && near(dbOf(one).busy, 3.8))
  assert.ok(near(group(five, 'writes_per_second').nodeShare, 0.4) && near(group(five, 'reads_per_second').nodeShare, 0.36) && near(dbOf(five).busy, 0.76))
  // 0.76 at 20 x the peak, so full at 20 / 0.76 x
  assert.strictEqual(breakingPoint(input(sql(5, 1))).multiplier, 26.315789474)
})

// Intent: one node down is one shard's problem: it loses a replica's worth of reads, or (with no replica) that shard's keys only
test('steady: one unit down costs one shard one node, never the whole database', () => {
  const lost = runSteady(input(sql(5, 1)), { multiplier: 20, removed: { db: 1 } })
  assert.ok(near(group(lost, 'reads_per_second').nodeShare, 3600 / 5000), 'the shard left with one node takes its fifth of the reads alone')
  assert.ok(near(group(lost, 'writes_per_second').nodeShare, 0.4), 'the replica is promoted, so no write ceiling is lost')
  // that one node does 0.72 reads + 0.4 writes = 1.12, so 0.12 / 1.12 of this one shard's fifth of the writes is dropped
  assert.ok(near(dbOf(lost).busy, 1.12) && near(endpoint(lost, POST).errorRate, 0.2 * (0.12 / 1.12)))
  assert.deepStrictEqual([dbOf(lost).down, dbOf(lost).shardsLost], [false, undefined])

  const bare = runSteady(input(sql(5, 0)), { multiplier: 1, removed: { db: 1 } })
  assert.deepStrictEqual([dbOf(bare).down, dbOf(bare).shards, dbOf(bare).shardsLost], [false, 5, 1])
  assert.ok(near(endpoint(bare, GET).errorRate, 0.2) && near(endpoint(bare, POST).errorRate, 0.2))
  assert.strictEqual(breakingPoint(input(sql(5, 0)), { removed: { db: 1 } }).multiplier, 0)
  assert.strictEqual(dbOf(runSteady(input(sql(5, 0)), { removed: { db: 5 } })).down, true)
})

// Intent: the timeline fails over the one shard that lost its primary; the other four keep taking writes meanwhile
test('timeline: one unit down stops one fifth of the writes until that shard promotes its replica', () => {
  const run = (db, params) => runTimeline(input(db), { faults: [{ fault: 'kill', at: 5, params: { part: 'db', ...params } }] }, { faults: FAULTS, retry: { max: 0 } })
  const r = run(sql(5, 1))
  const writes = endpoint(r, POST).errorRate
  assert.ok(near(writes[49], 0) && near(writes[50], 0.2) && near(writes[349], 0.2) && near(writes[350], 0))
  // the dead node was one of two in its shard, so half of a fifth of the reads fail until the health check at +10 s
  const reads = endpoint(r, GET).errorRate
  assert.ok(near(reads[100], 0.1) && near(reads[150], 0))
  assert.deepStrictEqual(r.events.map((e) => [e.atS, e.type]), [[5, 'units_lost'], [15, 'units_removed'], [35, 'failover']])
  assert.strictEqual(endpoint(run(sql(5, 1), { which: 'replica' }), POST).errorRate[100], 0)
  // with no replica there is nothing to promote: that shard stays down and the others carry on
  const bare = run(sql(5, 0))
  assert.ok(near(endpoint(bare, POST).errorRate[599], 0.2) && near(endpoint(bare, GET).errorRate[599], 0.2))
})

// Intent: work queued for a shard that is failing over waits for that shard. The other four have room to spare, but the message
// is not theirs to write. By hand: 100 creates a second, 20 for each shard; killed at 5 s, promoted at 35 s: 20 x 30 = 600 waiting.
test('timeline: a queue in front of 5 shards holds back the one shard\'s writes during its failover', () => {
  const spec = tinySpec((p, h) => {
    h.costs['POST /items'] = [{ role: 'server', op: 'handle', count: 1 }, { role: 'queue', op: 'send', count: 1 }, { role: 'worker', op: 'handle', count: 1, later: true }, { role: 'db', op: 'write', count: 1, later: true }]
  })
  const waiting = (replicas) => {
    const d = design(
      [client('u', 'user'), client('a', 'admin'), part('lb', 'load-balancer', { nodes: 16 }), server('srv', 600), sql(5, replicas), part('q', 'queue'), part('w', 'worker', { copies: 8 })],
      arrows(['u', 'lb'], ['a', 'lb'], ['lb', 'srv'], ['srv', 'db'], ['srv', 'q'], ['q', 'w'], ['w', 'db']),
    )
    const r = runTimeline(inputOf(spec, d), { faults: [{ fault: 'kill', at: 5, params: { part: 'db' } }] }, { faults: FAULTS, retry: { max: 0 } })
    assert.ok(endpoint(r, POST).errorRate.every((e) => e === 0), 'the caller only waits for the queue')
    return r.parts.find((p) => p.id === 'w').queue
  }
  const failover = waiting(1)
  assert.ok(near(failover[49], 0) && near(failover[199], 300) && near(failover[349], 600), `${failover[199]} ${failover[349]}`)
  assert.ok(near(failover[599], 0), 'the promoted primary takes what waited')
  // with no replica that shard never comes back, so its work only piles up while the other four carry on
  const bare = waiting(0)
  assert.ok(near(bare[349], 600) && near(bare[599], 1100), `${bare[349]} ${bare[599]}`)
})

// Intent: a popular key lives on one shard, so shards do not spread it (its replicas do, for reads)
test('steady: a hot key lands on one shard, and a database in one piece is judged as before', () => {
  const scenario = { multiplier: 20, hotKey: { endpoint: GET, share: 0.5 } }
  const hot = group(runSteady(input(sql(5, 1)), scenario), 'reads_per_second').hotUnit
  // 9,000 reads of the one key + a fifth of the other 9,000, on the two nodes that hold it (1.08), plus that shard's fifth of
  // the 2,000 writes (0.4)
  assert.ok(near(hot.demand, 10800) && hot.capacity === 10000 && near(hot.busy, 1.48))
  assert.strictEqual(group(runSteady(input(sql(1, 1)), scenario), 'reads_per_second').hotUnit, null)
})

// Intent: every node is rented; the disks hold the data once per copy, because shards split it
test('price: shards x (1 + replicas) instances, and the data billed once per copy', () => {
  const table = buildPriceTable(YAML.parse(fs.readFileSync(path.join(__dirname, '../judge2/hld/prices/aws.yaml'), 'utf8')))
  const spec = tinySpec()
  const lines = (db) => {
    const d = built(db)
    const priced = priceDesign({ design: d, costs: computeCosts(spec, d, computePaths(spec, d)), spec }, table).parts.find((p) => p.id === 'db')
    return Object.fromEntries(priced.lines.map((l) => [l.id, l.quantity]))
  }
  const one = lines(sql(1, 1))
  const five = lines(sql(5, 1))
  assert.strictEqual(five.instance_hours, 10 * 730)
  assert.ok(near(five.instance_hours, 5 * one.instance_hours) && near(five.storage, one.storage, 1e-12))
})

// Intent: the verdict itself: shards let the data fit (H-G11), stay within the problem's cap (H-G05) and survive a lost node (H-G12)
test('verdict: data spread over shards fits, the shards cap applies, and one unit down needs a replica per shard', async () => {
  const problem = tinyProblem()
  // 91 TiB at the start: more than one instance's 32 TiB, less than four shards' 128 TiB
  problem.data.entities[0] = { name: 'item', record_bytes: 1e6, initial_records: 1e8, growth_per_day: 0 }
  const files = { 'tiny/problem.yaml': YAML.stringify(problem), 'tiny/hld/hld.yaml': YAML.stringify(tinyHld()), 'tiny/hld/tests.visible.yaml': '[]', 'tiny/hld/tests.hidden.yaml': '[]' }
  const prepared = await prepareProblem({ problem: 'tiny', store: memoryStore(files), mode: 'submit' })
  const judged = (db) => {
    const two = [server('srvA', 8, BOTH, 'zone-a'), server('srvB', 8, BOTH, 'zone-b')]
    const r = judgeDesign(prepared, { parts: [client('u', 'user'), client('a', 'admin'), part('lb', 'load-balancer', { nodes: 2 }), ...two, db], arrows: arrows(['u', 'lb'], ['a', 'lb'], ['lb', 'srvA'], ['lb', 'srvB'], ['srvA', 'db'], ['srvB', 'db']) })
    return Object.fromEntries(r.tests.map((t) => [t.id, t.status]))
  }
  assert.strictEqual(judged(sql(1, 1))['H-G11'], 'fail')
  assert.strictEqual(judged(sql(4, 1))['H-G11'], 'pass')
  assert.strictEqual(judged(sql(4, 1))['H-G05'], 'pass')
  assert.strictEqual(judged(sql(5, 1))['H-G05'], 'fail')
  assert.strictEqual(judged(sql(4, 1))['H-G12'], 'pass')
  assert.strictEqual(judged(sql(4, 0))['H-G12'], 'fail')
})
