// tests: the shape of backend/judge2/lld/capacity.yaml, the LLD judge's own table of what one unit of each kind can do.
// The numbers themselves come from a docs study; these tests only guard that every claim keeps its audit record
// (value, unit, source, date, estimate flag, reason), so a hand edit cannot quietly drop a source.
const { test } = require('node:test')
const assert = require('node:assert')
const fs = require('fs')
const path = require('path')
const YAML = require('yaml')

const FILE = path.join(__dirname, '..', 'judge2', 'lld', 'capacity.yaml')

// every kind of 24-FORMATS.md sections 1 to 20; a missing one means the engine would have no number for that part
const KINDS = [
  'sql-database', 'cache', 'key-value-store', 'document-database', 'wide-column-database', 'object-storage',
  'search-engine', 'queue', 'pubsub', 'event-stream', 'worker', 'function', 'scheduler', 'server',
  'load-balancer', 'api-gateway', 'cdn', 'waf', 'dns', 'external-service',
  'vector-database',
  'time-series-database',
  'graph-database',
  'identity',
  'secrets',
  'ml-model',
  'monitoring',
  'data-warehouse',
  'data-pipeline',
  'file-storage',
  'workflow',
  'notification',
  'realtime-gateway',
  'coordination-service',
]

// official docs only (owner rule for L1); the one GitHub host is the OpenSearch project's own documentation source,
// used because docs.opensearch.org is blocked from the study session
const SOURCE_HOSTS = new Set([
  'docs.aws.amazon.com', 'learn.microsoft.com', 'cloud.google.com', 'docs.cloud.google.com',
  'redis.io', 'www.postgresql.org', 'raw.githubusercontent.com',
  // the etcd project's own documentation: coordination-service is run by the reader, no cloud documents it
  'etcd.io',
])
const GROUPS_REQUIRED = ['throughput', 'latency', 'limits']
const LEAF_KEYS = new Set(['value', 'unit', 'source', 'read', 'estimate', 'why', 'reasoning', 'others'])

// parsed once: all tests read the same document, and parseDocument reports duplicate keys that a plain parse would hide
const doc = YAML.parseDocument(fs.readFileSync(FILE, 'utf8'), { uniqueKeys: true })
const data = doc.toJS()

// a leaf is any mapping with a "value"; walking by that rule means a new group needs no change to the test
const isLeaf = (x) => x !== null && typeof x === 'object' && !Array.isArray(x) && 'value' in x
// collects [path, leaf] pairs under a node so each check can name the exact number that is wrong
const leavesOf = (node, prefix = '') => {
  if (isLeaf(node)) return [[prefix, node]]
  if (node === null || typeof node !== 'object' || Array.isArray(node)) return []
  return Object.entries(node).flatMap(([k, v]) => leavesOf(v, prefix ? `${prefix}.${k}` : k))
}
const allLeaves = leavesOf(data.kinds, 'kinds')
// the leaf at a dotted path under a kind, for the sanity relations below
const leafAt = (kind, group, key) => data.kinds[kind][group][key]

test('capacity.yaml parses with no errors and no duplicate keys', () => {
  // a duplicate kind key would silently drop the first block; the YAML parser reports it as an error
  assert.deepStrictEqual(doc.errors.map(String), [])
  assert.strictEqual(data.schema_version, 1)
})

test('every kind of 24-FORMATS.md has a block, and there are no others', () => {
  // an extra or misspelt kind would never be looked up by the engine, so it would hide a missing real one
  assert.deepStrictEqual(Object.keys(data.kinds).sort(), [...KINDS].sort())
})

test('every kind defines its unit, its chosen cloud and the groups the engine reads', () => {
  for (const kind of KINDS) {
    const k = data.kinds[kind]
    // the definition is what makes "one unit" mean something; without it a number has no size to scale by
    assert.ok(typeof k.unit?.definition === 'string' && k.unit.definition.length > 30, `${kind}: unit.definition`)
    // self-run only for the one kind no cloud sells; every other kind still names the cloud its numbers come from
    assert.ok(kind === 'coordination-service' ? k.chosen_cloud === 'self-run' : ['aws', 'azure', 'gcp'].includes(k.chosen_cloud), `${kind}: chosen_cloud`)
    assert.ok(leavesOf(k.unit.size).length >= 1, `${kind}: unit.size needs at least one number`)
    for (const g of GROUPS_REQUIRED) assert.ok(leavesOf(k[g]).length >= 1, `${kind}: group ${g} needs at least one number`)
  }
})

test('every leaf number has value, unit, source, read, estimate and why', () => {
  assert.ok(allLeaves.length >= 150, `expected the full study, found ${allLeaves.length} numbers`)
  for (const [p, l] of allLeaves) {
    // a number the engine can use must be finite and positive: zero or negative capacity would divide by nothing
    assert.ok(typeof l.value === 'number' && Number.isFinite(l.value) && l.value > 0, `${p}: value`)
    assert.ok(typeof l.unit === 'string' && l.unit.trim() !== '', `${p}: unit`)
    assert.ok(typeof l.why === 'string' && l.why.trim().length >= 10, `${p}: why`)
    // read is a calendar date string; unquoted YAML dates could turn into Date objects, so require the string form
    assert.ok(typeof l.read === 'string' && /^\d{4}-\d{2}-\d{2}$/.test(l.read), `${p}: read must be a YYYY-MM-DD string`)
    assert.strictEqual(typeof l.estimate, 'boolean', `${p}: estimate must be true or false`)
    // an unknown key is almost always a typo of one of the required ones, which would then look missing
    for (const key of Object.keys(l)) assert.ok(LEAF_KEYS.has(key), `${p}: unknown key ${key}`)
  }
})

test('an estimate gives its reasoning; a published number does not pretend to', () => {
  for (const [p, l] of allLeaves) {
    // the owner rule: where no official number exists the working is shown, so a reader can challenge it
    if (l.estimate) assert.ok(typeof l.reasoning === 'string' && l.reasoning.trim().length >= 20, `${p}: estimate needs reasoning`)
    else assert.ok(!('reasoning' in l), `${p}: reasoning is only for estimates`)
  }
})

test('every source is an https URL on an official host', () => {
  for (const [p, l] of allLeaves) {
    let url
    try { url = new URL(l.source) } catch { assert.fail(`${p}: source is not a URL`) }
    assert.strictEqual(url.protocol, 'https:', `${p}: source must be https`)
    assert.ok(SOURCE_HOSTS.has(url.hostname), `${p}: ${url.hostname} is not an official host`)
  }
})

test('others maps clouds to a note and never holds a bare number', () => {
  for (const [p, l] of allLeaves) {
    if (!('others' in l)) continue
    assert.ok(l.others && typeof l.others === 'object' && !Array.isArray(l.others), `${p}: others must be a map`)
    // a string keeps the other cloud's unit and page next to its number; a bare number would lose both
    for (const [cloud, note] of Object.entries(l.others)) assert.ok(typeof note === 'string' && note.length > 5, `${p}.others.${cloud}`)
  }
})

test('the file quotes no prices', () => {
  // the owner rule: capacity only. URLs are stripped first because some official page names contain "pricing"
  const stripped = JSON.stringify(data).replace(/https?:\/\/[^\s"]+/g, '')
  assert.ok(!/\$|USD|\bpric(e|es|ed|ing)\b/i.test(stripped), 'a price or currency appears in the study')
})

test('the SQL cost model carries the PostgreSQL planner constants the meter uses', () => {
  // these five are what turns a query plan into cost units (L-G14); the defaults are the documented ones
  const m = data.kinds['sql-database'].cost_model
  const expected = { seq_page_cost: 1.0, random_page_cost: 4.0, cpu_tuple_cost: 0.01, cpu_index_tuple_cost: 0.005, cpu_operator_cost: 0.0025 }
  for (const [k, v] of Object.entries(expected)) {
    assert.strictEqual(m[k]?.value, v, `cost_model.${k}`)
    assert.strictEqual(m[k].estimate, false, `cost_model.${k} is a published default`)
  }
  for (const k of ['cost_unit_ms', 'cpu_ms_per_row_scanned', 'btree_fanout', 'insert_cpu_ms', 'insert_cpu_ms_per_index', 'commit_flush_ms']) {
    assert.ok(m[k], `cost_model.${k} is missing`)
  }
})

test('numbers that must keep an order do (a typo of a digit would break the engine silently)', () => {
  // each pair is a published or derived relation: the larger one is the cheaper operation or the looser limit
  assert.ok(leafAt('queue', 'throughput', 'fifo_messages_per_s').value < leafAt('queue', 'throughput', 'fifo_messages_per_s_batched').value)
  assert.ok(leafAt('key-value-store', 'throughput', 'strong_reads_per_s_4kb').value < leafAt('key-value-store', 'throughput', 'eventual_reads_per_s_4kb').value)
  assert.ok(leafAt('key-value-store', 'throughput', 'transactional_writes_per_s_1kb').value < leafAt('key-value-store', 'throughput', 'writes_per_s_1kb').value)
  assert.ok(leafAt('cache', 'latency', 'server_p50_ms').value < leafAt('cache', 'latency', 'round_trip_typical_ms').value)
  assert.ok(leafAt('cache', 'latency', 'round_trip_typical_ms').value < leafAt('cache', 'latency', 'round_trip_p99_ms').value)
  assert.ok(leafAt('sql-database', 'latency', 'point_read_typical_ms').value < leafAt('sql-database', 'latency', 'point_read_p99_ms').value)
  assert.ok(leafAt('event-stream', 'latency', 'propagation_fanout_ms').value < leafAt('event-stream', 'latency', 'propagation_ms').value)
  assert.ok(leafAt('wide-column-database', 'concurrency', 'max_cpu_percent_for_latency').value < leafAt('wide-column-database', 'concurrency', 'max_cpu_percent_for_throughput').value)
})
