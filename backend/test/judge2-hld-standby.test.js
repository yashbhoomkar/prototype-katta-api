'use strict'
// Why this file exists: some stores keep a standby copy whatever is drawn (services.yaml `built_in_standby`). A drawing with no
// replica of such a store must not lose it for good, and one of any other store must still.
const { test } = require('node:test')
const assert = require('node:assert/strict')
const fs = require('fs')
const path = require('path')
const { parseYaml, buildDesignGraph, blocksFromComponents, withServices } = require('../judge2/hld/load')
const { analyseLoad } = require('../judge2/hld/engine/steady')
const { computePaths } = require('../judge2/hld/route')
const { computeCosts } = require('../judge2/hld/costs')
const { makeContext } = require('../judge2/hld/tests/context')
const unitDown = require('../judge2/hld/tests/kinds/unitDown')
const { capacity, client, server, part, arrows, tinySpec } = require('./judge2-hld-kit')

const read = (file) => fs.readFileSync(path.join(__dirname, '..', file), 'utf8')
const blocks = blocksFromComponents(JSON.parse(read('../content/components.json')))
// Why the real file: which services have a standby, and after how long, is what ships
const table = withServices(capacity, parseYaml(read('judge2/hld/services.yaml'), 'services.yaml'), blocks)

// Why one small drawing: clients, two servers in two zones and one store with no drawn replica, at a load it takes easily
function inputOf(kind, sizes = {}) {
  const spec = tinySpec((p) => { p.traffic.peak_rps = 100 })
  const design = buildDesignGraph(
    { parts: [client('u', 'user'), client('a', 'admin'), server('api', 2), server('api2', 2, undefined, 'zone-b'), part('x', kind, sizes)], arrows: arrows(['u', 'api'], ['a', 'api'], ['u', 'api2'], ['a', 'api2'], ['api', 'x'], ['api2', 'x']) },
    table,
    { blocks },
  )
  const paths = computePaths(spec, design)
  return { spec, design, paths, costs: computeCosts(spec, design, paths), capacity: table }
}

// Why the last five seconds: what matters is whether the errors end, not how many there were while the standby took over
function errorsAtEnd(kind, fault, sizes) {
  const report = makeContext(inputOf(kind, sizes)).timeline({ faults: [fault] })
  return Math.max(...report.endpoints.map((e) => Math.max(...e.errorRate.slice(-50))))
}
const kill = { fault: 'kill', at: 10, params: { part: 'x' } }
const zoneA = { fault: 'zone_down', at: 10, params: { zone: 'zone-a' } }

test('a store with a built-in standby comes back after a killed unit', () => {
  for (const kind of ['aws.dynamodb', 'aws.keyspaces', 'aws.aurora-dsql', 'gcp.spanner', 'gcp.firestore', 'gcp.alloydb', 'azure.cosmos-db', 'azure.sql-database', 'azure.sql-managed-instance']) {
    assert.equal(errorsAtEnd(kind, kill), 0, kind)
  }
})

// Why: the standby is a property of the service, so one without it (no drawn replica) must stay down, as before
test('RDS, Cloud SQL, Azure PostgreSQL and the basic database with no replica still die for good', () => {
  for (const kind of ['aws.rds', 'aws.aurora', 'gcp.cloud-sql', 'azure.database-postgresql', 'azure.database-mysql', 'sql-database']) {
    assert.ok(errorsAtEnd(kind, kill) > 0.5, kind)
  }
})

// Why `spans_zones`: Azure SQL and Cosmos DB keep the copy in one zone unless zone redundancy is chosen
test('a lost zone is covered only by a standby that spans zones', () => {
  assert.equal(errorsAtEnd('gcp.spanner', zoneA), 0)
  assert.equal(errorsAtEnd('aws.dynamodb', zoneA), 0)
  assert.ok(errorsAtEnd('azure.sql-database', zoneA) > 0.5)
  assert.ok(errorsAtEnd('azure.cosmos-db', zoneA) > 0.5)
})

test('the standby takes over only after its failover time', () => {
  const report = makeContext(inputOf('azure.sql-database')).timeline({ faults: [kill] })
  assert.equal(report.events.find((e) => e.type === 'failover').atS, 40)
})

// Why: one unit down is the long-run state, by which the standby is back; a drawn replica keeps the older rule
test('one unit down passes for a built-in standby and fails a lone RDS', () => {
  const run = (kind) => unitDown.run(makeContext(inputOf(kind)), { checks: ['under_busy'], max_busy: 1 })
  assert.equal(run('gcp.spanner').status, 'pass')
  assert.equal(run('aws.rds').status, 'fail')
  assert.equal(inputOf('gcp.spanner', { replicas: 1 }).design.parts.find((p) => p.id === 'x').standby, undefined)
})

// Why: the standby brings back what was there and adds nothing
test('a standby adds no capacity', () => {
  const total = (kind) => {
    const load = analyseLoad(inputOf(kind), { multiplier: 1 })
    return [...load.parts.find((p) => p.part.id === 'x').groups.values()].map((g) => g.total)
  }
  assert.deepEqual(total('aws.dynamodb'), total('key-value-store'))
})

// Why this wrong design: only the Storage queue row catches it, the basic queue's own number is another service's
test('a Storage queue above 2,000 messages a second drops, four queues take the same load', () => {
  const load = (rps) => {
    const spec = tinySpec((p, h) => {
      p.traffic.peak_rps = rps * 10
      h.costs['POST /items'] = [{ role: 'server', op: 'handle', count: 1 }, { role: 'queue', op: 'send', count: 1 }]
      h.costs['GET /items/{id}'] = [{ role: 'server', op: 'handle', count: 1 }]
    })
    const design = buildDesignGraph({ parts: [client('u', 'user'), client('a', 'admin'), server('api', 10), part('q', 'azure.queue-storage', {})], arrows: arrows(['u', 'api'], ['a', 'api'], ['api', 'q']) }, table, { blocks })
    const paths = computePaths(spec, design)
    const out = analyseLoad({ spec, design, paths, costs: computeCosts(spec, design, paths), capacity: table }, { multiplier: 1 })
    return [...out.parts.find((p) => p.part.id === 'q').groups.values()][0]
  }
  assert.equal(load(1900).dropFraction, 0)
  assert.ok(load(5000).dropFraction > 0.5)
})
