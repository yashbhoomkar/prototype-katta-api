// tests: one work budget per SQL or document node (engine/steady.js shareNode, engine/timeline.js). Reads and writes are done by
// the same machine and every replica replays every write, so a node is as busy as writes / write limit plus its share of the
// reads / read limit. The tiny problem with no cache: 900 reads and 100 writes a second at the peak; one SQL node reads 5,000 a
// second and one primary writes 1,000 (capacity.yaml).
const { test } = require('node:test')
const assert = require('node:assert')
const { runSteady, breakingPoint, runTimeline } = require('../judge2/hld/engine')
const { FAULTS } = require('../judge2/hld/faults')
const { CHECKS } = require('../judge2/hld/checks')
const { tinySpec, client, server, part, arrows, design, inputOf, near } = require('./judge2-hld-kit')

const GET = 'GET /items/{id}'
const POST = 'POST /items'

// Why one drawing: the database is the only part that can be short, so every number below is the database's
const input = (db) => inputOf(tinySpec(), design(
  [client('u', 'user'), client('a', 'admin'), part('lb', 'load-balancer', { nodes: 16 }), server('srv', 600), db],
  arrows(['u', 'lb'], ['a', 'lb'], ['lb', 'srv'], ['srv', db.id]),
))
const sql = (sizes) => part('db', 'sql-database', sizes)
const steady = (db, scenario) => runSteady(input(db), scenario)
const dbOf = (report) => report.parts.find((p) => p.id === 'db')
const group = (report, limit) => dbOf(report).groups.find((g) => g.limit === limit)
const endpoint = (report, key) => report.endpoints.find((e) => e.key === key)

// Intent: the reason for the rule. At 8 x: 7,200 reads over 2 nodes = 72 % and 800 writes = 80 %. Each fits alone, the node does
// not (152 %), so 1 - 1 / 1.52 of both kinds of work is dropped
test('reads and writes that fit apart but not together fail, and the message says why', () => {
  const r = steady(sql({ replicas: 1 }), { multiplier: 8 })
  assert.ok(near(group(r, 'reads_per_second').nodeShare, 0.72) && near(group(r, 'writes_per_second').nodeShare, 0.8))
  assert.ok(near(dbOf(r).busy, 1.52) && dbOf(r).over && dbOf(r).limit === 'writes_per_second', 'the larger share is the one named')
  for (const key of [GET, POST]) assert.ok(near(endpoint(r, key).errorRate, 0.52 / 1.52))
  const check = CHECKS.under_busy.check(r)
  assert.strictEqual(check.reason, 'db is 152 % busy (reads 72 % + writes 80 % of one node, as reads and writes share it); the limit is 100 %.')
  assert.strictEqual(check.safe, 'Busiest part: db, over 100 % (reads and writes share each node)')
  // 19 % at 1 x (9 % reads + 10 % writes), so full at 1 / 0.19 x
  assert.deepStrictEqual(breakingPoint(input(sql({ replicas: 1 }))), { multiplier: 5.263157895, part: 'db', limit: 'writes_per_second', hotUnit: false, shared: true })
})

// Intent: more replicas spread the reads and nothing else: 0.8 + 7,200 / 5,000 / n
test('replicas help reads but not writes', () => {
  const busy = (replicas) => dbOf(steady(sql({ replicas }), { multiplier: 8 })).busy
  assert.ok(near(busy(0), 2.24) && near(busy(1), 1.52) && near(busy(5), 1.04))
  // at 11 x the writes alone are 110 %: no number of replicas helps
  assert.ok(dbOf(steady(sql({ replicas: 100 }), { multiplier: 11 })).busy > 1.1)
})

// Intent: a key-value table sells read and write capacity apart, so its limits are judged apart, as before
test('a key-value store is not added up', () => {
  // one partition at 3 x: 2,700 of 3,000 reads and 300 of 1,000 writes
  const r = steady(part('db', 'key-value-store', { shards: 1 }), { multiplier: 3 })
  assert.ok(near(group(r, 'reads_per_second').busy, 0.9) && near(group(r, 'writes_per_second').busy, 0.3) && near(dbOf(r).busy, 0.9))
  assert.strictEqual(group(r, 'reads_per_second').nodeShare, undefined)
})

// Intent: the hot key's shard is one node budget too. 2 shards of 1 node at 4 x, half of the reads on one key: each shard has
// 1,800 reads (36 %) and 200 writes (20 %) on average; the hot shard has 1,800 + 900 reads (54 %) and the same 20 %
test('the average shard and the hot shard are each a sum of reads and writes', () => {
  const r = steady(sql({ shards: 2 }), { multiplier: 4, hotKey: { endpoint: GET, share: 0.5 } })
  const hot = group(r, 'reads_per_second').hotUnit
  assert.ok(near(hot.demand, 2700) && near(hot.busy, 0.74) && near(dbOf(r).busy, 0.74))
  assert.ok(near(group(r, 'writes_per_second').hotUnit.busy, 0.74))
  assert.ok(near(dbOf(steady(sql({ shards: 2 }), { multiplier: 4 })).busy, 0.56))
})

// Intent: a lost node takes read capacity only; the others still replay every write. At 5 x with 2 replicas: 4,500 reads over
// 3 nodes = 30 % + 50 % writes; over 2 nodes = 45 % + 50 %
test('a node down spreads the reads over fewer nodes and leaves the writes on each', () => {
  assert.ok(near(dbOf(steady(sql({ replicas: 2 }), { multiplier: 5 })).busy, 0.8))
  const lost = steady(sql({ replicas: 2 }), { multiplier: 5, removed: { db: 1 } })
  assert.ok(near(group(lost, 'reads_per_second').nodeShare, 0.45) && near(group(lost, 'writes_per_second').nodeShare, 0.5) && near(dbOf(lost).busy, 0.95))
})

// Intent: the two engines must give the same answer at a constant load: the same busy share at every step, and, once the queues
// have filled, the same share of requests lost. In one piece and in shards.
test('steady and timeline agree at a constant load', () => {
  for (const [db, multiplier, busy] of [[sql({ replicas: 1 }), 8, 1.52], [sql({ replicas: 1 }), 4, 0.76], [sql({ shards: 2 }), 8, 1.12]]) {
    assert.ok(near(dbOf(steady(db, { multiplier })).busy, busy))
    const r = runTimeline(input(db), { multiplier }, { faults: FAULTS, retry: { max: 0 } })
    assert.ok(dbOf(r).busy.every((b) => near(b, busy)), `${busy}: ${dbOf(r).busy[599]}`)
    const lost = busy > 1 ? 1 - 1 / busy : 0
    for (const key of [GET, POST]) assert.ok(near(endpoint(r, key).errorRate[599], lost, 1e-3), `${busy} ${key}: ${endpoint(r, key).errorRate[599]}`)
  }
})

// Intent: with no primary there are no writes to replay, so the reads have the node to themselves until the promotion
test('a dead primary stops the writes and frees their share of the node for reads', () => {
  const r = runTimeline(input(sql({ replicas: 1 })), { multiplier: 5, faults: [{ fault: 'kill', at: 5, params: { part: 'db' } }] }, { faults: FAULTS, retry: { max: 0 } })
  const reads = dbOf(r).groups.find((g) => g.limit === 'reads_per_second')
  // before: 45 % reads + 50 % writes. After the health check, before the promotion: 4,500 reads on the one node left = 90 %
  assert.ok(near(reads.busy[0], 0.95) && near(reads.busy[200], 0.9) && near(endpoint(r, GET).errorRate[200], 0))
  assert.ok(near(endpoint(r, POST).errorRate[200], 1))
})
