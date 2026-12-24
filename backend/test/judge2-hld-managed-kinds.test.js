// Why: the realtime gateway, notification service and workflow take load and show a price like the other parts; a
// limit name or a role that does not match would silently leave them at no load
const test = require('node:test')
const assert = require('node:assert/strict')
const fs = require('node:fs')
const path = require('node:path')
const YAML = require('yaml')
const { buildCapacity, capacityOf } = require('../judge2/hld/load/capacity')
const { KIND_OPS } = require('../judge2/hld/engine/ops')
const schema = require('../judge2/hld/schema/hld.schema.json')

const capacity = buildCapacity(YAML.parse(fs.readFileSync(path.join(__dirname, '../judge2/hld/capacity.yaml'), 'utf8')))
const ROLE = { realtime_gateway: 'realtime', notification: 'notification', workflow: 'workflow' }

test('each of the three kinds has a role a problem can name and a limit for each of its operations', () => {
  for (const [kind, role] of Object.entries(ROLE)) {
    assert.equal(capacity.kinds[kind].role, role)
    assert.ok(JSON.stringify(schema).includes(`"${role}"`), role)
    for (const op of Object.values(KIND_OPS[kind].ops)) assert.ok(capacityOf(capacity, kind, op.limit, {}).total > 0, `${kind} ${op.limit}`)
  }
})

test('every cloud lists the three kinds in its price table', () => {
  for (const cloud of ['aws', 'azure', 'gcp']) {
    const { kinds } = YAML.parse(fs.readFileSync(path.join(__dirname, `../judge2/hld/prices/${cloud}.yaml`), 'utf8'))
    for (const kind of Object.keys(ROLE)) assert.ok(kinds[kind], `${cloud} ${kind}`)
  }
})

// Why: the four data kinds and the coordination service take load and are listed in every price table, priced or said not to be
const DATA = { graph_database: 'graph', time_series_database: 'timeseries', vector_database: 'vector', file_storage: 'file_store', coordination: 'coordination' }

test('each data kind has a role and a limit for each operation, and a row in every cloud', () => {
  for (const [kind, role] of Object.entries(DATA)) {
    assert.equal(capacity.kinds[kind].role, role)
    assert.ok(JSON.stringify(schema).includes(`"${role}"`), role)
    for (const op of Object.values(KIND_OPS[kind].ops)) assert.ok(capacityOf(capacity, kind, op.limit, { nodes: 3 }).total > 0, `${kind} ${op.limit}`)
  }
  for (const cloud of ['aws', 'azure', 'gcp']) {
    const { kinds } = YAML.parse(fs.readFileSync(path.join(__dirname, `../judge2/hld/prices/${cloud}.yaml`), 'utf8'))
    for (const kind of Object.keys(DATA)) assert.ok(kinds[kind] && (kinds[kind].lines.length > 0 || kinds[kind].service === null), `${cloud} ${kind}`)
    // no cloud sells etcd: its members are priced as that cloud's server
    assert.equal(kinds.coordination.lines[0].usd, kinds.server.lines[0].usd)
  }
})

// Why: the point of a quorum on the HLD side too: 1 of 3 lost changes nothing in the steady load, 2 of 3 stop it, and losing
// the leader stops it only for one election
test('a coordination service serves only with a majority of its members', () => {
  const { runSteady, runTimeline } = require('../judge2/hld/engine')
  const { tinySpec, client, server, part, arrows, design, inputOf } = require('./judge2-hld-kit')
  const spec = tinySpec((p, h) => h.costs['POST /items'].push({ role: 'coordination', op: 'write', count: 1 }))
  const input = inputOf(spec, design(
    [client('u', 'user'), client('a', 'admin'), part('lb', 'load-balancer', { nodes: 4 }), server('srv', 8), part('db', 'sql-database', { replicas: 1 }), part('zk', 'coordination-service', { nodes: 3 })],
    arrows(['u', 'lb'], ['a', 'lb'], ['lb', 'srv'], ['srv', 'db'], ['srv', 'zk']),
  ))
  const at = (lost) => runSteady(input, { removed: { zk: lost } })
  const post = (report) => report.endpoints.find((e) => e.key === 'POST /items').errorRate
  assert.equal(post(at(0)), 0)
  assert.equal(post(at(1)), 0)
  assert.equal(post(at(2)), 1)
  assert.equal(at(2).parts.find((p) => p.id === 'zk').down, true)
  const { FAULTS } = require('../judge2/hld/faults')
  const { events } = runTimeline(input, { faults: [{ fault: 'kill', at: 5, params: { part: 'zk' } }] }, { faults: FAULTS })
  const seen = (type) => events.find((e) => e.part === 'zk' && e.type === type)
  // one election of about a second, not the tens of seconds of a database failover
  assert.ok(seen('failover') && seen('failover').atS - seen('units_lost').atS <= 2, JSON.stringify(events))
})

// Why: the last six kinds take load and are listed in every price table, priced or said not to be
const LAST = { identity: 'identity', secrets: 'secrets', ml_model: 'model', monitoring: 'monitoring', data_warehouse: 'warehouse', data_pipeline: 'pipeline' }

test('each of the last managed kinds has a role and a limit for each operation, and a row in every cloud', () => {
  for (const [kind, role] of Object.entries(LAST)) {
    assert.equal(capacity.kinds[kind].role, role)
    assert.ok(JSON.stringify(schema).includes(`"${role}"`), role)
    for (const op of Object.values(KIND_OPS[kind].ops)) assert.ok(capacityOf(capacity, kind, op.limit, {}).total > 0, `${kind} ${op.limit}`)
  }
  for (const cloud of ['aws', 'azure', 'gcp']) {
    const { kinds } = YAML.parse(fs.readFileSync(path.join(__dirname, `../judge2/hld/prices/${cloud}.yaml`), 'utf8'))
    for (const kind of Object.keys(LAST)) assert.ok(kinds[kind] && (kinds[kind].lines.length > 0 || kinds[kind].service === null), `${cloud} ${kind}`)
  }
})

// Why: a pipeline reads a stream on its own; if it did not count as a reader, later work behind the stream would be nobody's
test('a data pipeline reads the stream that points at it', () => {
  const { hasReader } = require('../judge2/hld/shape/graph')
  const stream = { id: 's', role: 'stream' }
  const design = { parts: [stream, { id: 'p', role: 'pipeline' }], arrows: [{ from: 's', to: 'p' }] }
  assert.equal(hasReader(design, stream), true)
})
