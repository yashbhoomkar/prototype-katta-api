// The LLD judge's engine (L-G15, judge2/lld/engine/): demand, capacity, latency, faults and time, on a small design and
// hand-written MeasuredCosts. Why hand-written: each number below can then be worked out from capacity.yaml.
const test = require('node:test')
const assert = require('node:assert')

const { engineDesign } = require('../judge2/lld/engine/design')
const { evaluate, busiestPool } = require('../judge2/lld/engine/steady')
const { simulate } = require('../judge2/lld/engine/timeline')
const { scenario } = require('../judge2/lld/engine/state')
const { FAULTS } = require('../judge2/lld/faults')
const { overload } = require('../judge2/lld/engine/explain')
const { hitRatio } = require('../judge2/lld/meter/hitRatio')

// Why one server in front of one database: the smallest design with a queue at two parts and a replica to lose
const SPECS = [
  { name: 'api', kind: 'server', sizes: { copies: 4 }, settings: {}, arrows: ['db'] },
  { name: 'db', kind: 'sql-database', sizes: { replicas: 1 }, settings: {}, arrows: [] },
]
const row = (part, operation, count, bytes = 500) => ({ part, operation, count, bytes })
// Why: one open makes `reads` reads, so the database's share is easy to work out
const costsWith = (reads) => ({
  endpoints: [{ endpoint: 'GET /x', share: 1, calls: [row('api', 'GET', 1), row('db', 'SELECT', reads)], after: [], cache: null }],
  background: [], caches: [], consumers: [], queries: [],
})
const GOALS = { peakRps: 2000, records: 1000, skew: { top: 0.01, takes: 0.9 }, reads: new Set(['GET /x']), maxErrorRate: 0.01 }
const pool = (result, part, name) => result.pools.find((p) => p.part === part && p.pool === name)

test('busy share is demand over capacity, at the copies and units of the drawing', () => {
  const result = evaluate(engineDesign(SPECS), costsWith(3), GOALS)
  // Why: 2000 requests a second over 4 copies of 1000; 6000 reads over 2 instances of 8000
  assert.strictEqual(pool(result, 'api', 'all').busy, 0.5)
  assert.strictEqual(pool(result, 'db', 'read').busy, 0.375)
  assert.strictEqual(result.errorRate, 0)
})

test('past 100 % the share above the limit fails, and waiting raises the 99th percentile', () => {
  const design = engineDesign(SPECS)
  const calm = evaluate(design, costsWith(3), GOALS)
  const over = evaluate(design, costsWith(12), GOALS)
  // Why: 24000 reads against 16000 serve two requests in three per read
  assert.strictEqual(busiestPool(over.pools).part, 'db')
  assert.ok(over.errorRate > 0.9, `${over.errorRate}`)
  assert.ok(over.endpoints[0].p99 > calm.endpoints[0].p99)
})

test('a lost replica halves the reads; a zone takes the units in it; a slow part takes less', () => {
  const design = engineDesign(SPECS)
  const after = (fault, params) => {
    const engine = scenario(design)
    FAULTS[fault].applyToEngine(engine, params, 0)
    return evaluate(design, costsWith(3), GOALS, { events: engine.events, t: 3600, replace: false })
  }
  assert.strictEqual(pool(after('kill', { part: 'db', units: 1 }), 'db', 'read').capacity, 8000)
  assert.strictEqual(pool(after('slow', { part: 'db', factor: 5 }), 'db', 'read').capacity, 3200)
  assert.ok(pool(after('zone_down', { zone: 'a' }), 'api', 'all').capacity < 4000)
})

test('the timeline: errors while a dead copy still gets traffic, none once the health check removes it', () => {
  const design = engineDesign([...SPECS, { name: 'lb', kind: 'load-balancer', sizes: { nodes: 2 }, settings: {}, arrows: ['api'] }])
  const engine = scenario(design)
  FAULTS.kill.applyToEngine(engine, { part: 'api', units: 1 }, 10)
  const { steps } = simulate(design, costsWith(1), GOALS, { events: engine.events })
  const at = (t) => steps.find((s) => s.t >= t).errorRate
  assert.strictEqual(at(5), 0)
  assert.ok(at(11) > 0.2, `${at(11)}`)
  // Why 59 s: past the 20 s the default health check takes (interval 10 s, 2 failed checks)
  assert.strictEqual(at(59), 0)
})

// Why: 21 section 13, same input same output
test('the engine gives the same answer twice', () => {
  const design = engineDesign(SPECS)
  const strip = (r) => JSON.parse(JSON.stringify({ pools: r.pools, endpoints: r.endpoints, errorRate: r.errorRate }))
  assert.deepStrictEqual(strip(evaluate(design, costsWith(12), GOALS)), strip(evaluate(design, costsWith(12), GOALS)))
  assert.deepStrictEqual(simulate(design, costsWith(12), GOALS), simulate(design, costsWith(12), GOALS))
})

// Why two read endpoints and two kinds of call: the hot key's load is their sum, and counting only the last one let an
// overloaded shard or row pass
test('one much-read key: every call and every read endpoint adds to its shard and its row', () => {
  const design = engineDesign([SPECS[0], { ...SPECS[1], sizes: { shards: 2 } }])
  const calls = [row('api', 'GET', 1), row('db', 'SELECT', 1), row('db', 'UPDATE', 1), row('db', 'INSERT', 1)]
  const endpoint = (name) => ({ endpoint: name, share: 0.5, calls, after: [], cache: null })
  const costs = { ...costsWith(1), endpoints: [endpoint('GET /x'), endpoint('GET /y')] }
  const result = evaluate(design, costs, { ...GOALS, reads: new Set(['GET /x', 'GET /y']) }, { hotShare: 0.1 })
  // Why: a tenth of 2000 reads is 200; half of 2000 even reads and the other half of the hot 200 land on one shard
  assert.strictEqual(pool(result, 'db', 'read').hot.demand, 1100)
  // Why: 200 updates and 200 inserts on top of one shard's half of 4000 writes
  assert.strictEqual(pool(result, 'db', 'write').hot.demand, 2200)
  assert.strictEqual(pool(result, 'db', 'row').demand, 200)
})

// Why: a find-and-change counted as a read took the reads' larger rate and both replicas
test('a document store: find-and-change calls are writes, finds and counts are reads', () => {
  const { model } = engineDesign([{ name: 'docs', kind: 'document-database', sizes: {}, settings: {}, arrows: [] }]).parts.get('docs')
  for (const op of ['find_one_and_update', 'find_one_and_delete', 'find_one_and_replace', 'insert_one', 'update_one']) assert.strictEqual(model.pool(op), 'write', op)
  for (const op of ['find', 'find_one', 'find links', 'count_documents', 'aggregate', 'distinct']) assert.strictEqual(model.pool(op), 'read', op)
})

// Why: a pull and an acknowledgement once counted against the publish quota, so a topic with a worker took three per message
test('a topic: only publishes count against the publish quota', () => {
  const design = engineDesign([
    { name: 'api', kind: 'server', sizes: { copies: 64 }, settings: {}, arrows: ['opens'] },
    { name: 'opens', kind: 'pubsub', sizes: {}, settings: {}, arrows: [] },
  ])
  const calls = [row('api', 'GET', 1), row('opens', 'Publish', 1), row('opens', 'ReceiveMessage', 1), row('opens', 'DeleteMessage', 1)]
  const result = evaluate(design, { ...costsWith(0), endpoints: [{ endpoint: 'GET /x', share: 1, calls, after: [], cache: null }] }, { ...GOALS, peakRps: 12000 })
  // Why: 12,000 publishes of 30,000; the pulls and acknowledgements are 24,000 of a quota of their own
  assert.strictEqual(pool(result, 'opens', 'write').busy, 0.4)
  assert.strictEqual(pool(result, 'opens', 'read').busy, 0.8)
  assert.strictEqual(result.errorRate, 0)
})

// Why: with all the reads on the top keys the others are never read, and their 0 / 0 made the ratio not a number
test('hit ratio: a class of keys that is never read leaves the memory limit in force', () => {
  const base = { keys: 1000000, topFraction: 0.01, topShare: 1, readsPerSecond: 1000, entryBytes: 100, policy: 'allkeys-lru', ttlSeconds: null }
  const tight = hitRatio({ ...base, capacityBytes: 1000 * 100 })
  assert.ok(tight > 0 && tight < 0.2, `${tight}`)
  assert.strictEqual(hitRatio({ ...base, capacityBytes: Infinity }), 1)
  assert.throws(() => hitRatio({ ...base, capacityBytes: NaN }), /not a number/)
})

// Why: every comparison with NaN is false, so without this a part with no number passes every test
test('a demand or capacity that is not a number is an error, never a pass', () => {
  const design = engineDesign(SPECS)
  assert.throws(() => evaluate(design, costsWith(NaN), GOALS), /the engine got NaN for/)
  design.parts.get('api').perGroup = NaN
  assert.throws(() => evaluate(design, costsWith(1), GOALS), /the engine got NaN for the capacity of api/)
})

// Why: a table's rate was once its default quota whatever its partitions, so one partition passed 60,000 writes a second
// and no drawing could be too small. Partitions add up (the HLD judge's rule); one key still lives on one of them
test('a key-value table takes what its partitions add up to, and one key only one partition', () => {
  const at = (shards, hotShare = 0) => {
    const design = engineDesign([{ name: 't', kind: 'key-value-store', sizes: { shards }, settings: {}, arrows: [] }])
    const costs = {
      endpoints: [{ endpoint: 'GET /x', share: 1, calls: [row('t', 'PutItem', 1), row('t', 'GetItem', 1)], after: [], cache: null }],
      background: [], caches: [], consumers: [], queries: [],
    }
    const result = evaluate(design, costs, { ...GOALS, peakRps: 60000 }, { hotShare })
    return { ...result, says: overload(design, costs, result, pool(result, 't', 'write'), {}) }
  }
  const enough = at(80)
  assert.strictEqual(pool(enough, 't', 'write').capacity, 80000)
  assert.strictEqual(pool(enough, 't', 'read').capacity, 240000)
  assert.strictEqual(enough.errorRate, 0)
  const few = at(40)
  assert.strictEqual(pool(few, 't', 'write').busy, 1.5)
  assert.ok(few.errorRate > 0.3, `${few.errorRate}`)
  // Why the words too: a design that passed under the old rule now fails, and its reader must see what to change
  assert.match(few.says, /t has 40 partitions, and one takes 1,000 writes a second\.$/)
  // Why 6000 of 60,000: a tenth on one key is far past one partition's 1,000 writes, however many the table has
  const hot = at(80, 0.1)
  assert.strictEqual(pool(hot, 't', 'write').hot.capacity, 1000)
  assert.ok(pool(hot, 't', 'write').busy > 1)
  // Why no count here: more partitions do not help one key
  assert.match(hot.says, /^t, the partition with one much-read key/)
  assert.doesNotMatch(hot.says, /80 partitions/)
})

// Why: a finding about one endpoint quoted other endpoints' SELECTs, which sends the reader to the wrong code
test('an overload quotes only the queries its endpoint ran', () => {
  const query = (statement, line, endpoints) => ({ part: 'db', statement, file: 'api.py', line, fullReads: [], endpoints })
  const costs = { ...costsWith(12), queries: [query('SELECT mine', 1, ['GET /x']), query('SELECT theirs', 2, ['GET /y']), query('SELECT unknown', 3)] }
  const design = engineDesign(SPECS)
  const result = evaluate(design, costs, GOALS)
  const said = overload(design, costs, result, busiestPool(result.pools))
  assert.match(said, /api\.py line 1\).*It ran: SELECT mine$/)
})
