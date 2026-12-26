'use strict'
// Why this file exists: a part that stands for a named cloud service must be judged by that service's limits (services.yaml),
// a basic part exactly by capacity.yaml, and a wrong row in services.yaml must stop the load.
const { test } = require('node:test')
const assert = require('node:assert/strict')
const fs = require('fs')
const path = require('path')
const { parseYaml, buildDesignGraph, blocksFromComponents, withServices, HldLoadError } = require('../judge2/hld/load')
const { partCapacity } = require('../judge2/hld/load/capacity')
const { UNLIMITED } = require('../judge2/hld/load/services')
const { analyseLoad } = require('../judge2/hld/engine/steady')
const { computePaths } = require('../judge2/hld/route')
const { computeCosts } = require('../judge2/hld/costs')
const { capacity, client, server, part, arrows, tinySpec } = require('./judge2-hld-kit')

const read = (file) => fs.readFileSync(path.join(__dirname, '..', file), 'utf8')
const blocks = blocksFromComponents(JSON.parse(read('../content/components.json')))
const file = parseYaml(read('judge2/hld/services.yaml'), 'services.yaml')
// Why the real file: the two directions below must hold for the numbers that ship
const table = withServices(capacity, file, blocks)

// Why one builder: both directions are the same drawing with one managed part swapped; `rps` is all writes to that part
function loadOf(kind, role, op, rps) {
  const spec = tinySpec((p, h) => {
    p.traffic.peak_rps = rps * 10
    h.costs['POST /items'] = [{ role: 'server', op: 'handle', count: 1 }, { role, op, count: 1 }]
    h.costs['GET /items/{id}'] = [{ role: 'server', op: 'handle', count: 1 }]
  })
  const design = buildDesignGraph(
    { parts: [client('u', 'user'), client('a', 'admin'), server('api', 10), part('x', kind)], arrows: arrows(['u', 'api'], ['a', 'api'], ['api', 'x']) },
    table,
    { blocks },
  )
  const paths = computePaths(spec, design)
  const load = analyseLoad({ spec, design, paths, costs: computeCosts(spec, design, paths), capacity: table }, { multiplier: 1 })
  const [group] = load.parts.find((p) => p.part.id === 'x').groups.values()
  return { part: design.parts.find((p) => p.id === 'x'), group }
}

// Why: the failure this file was made for, a correct SQS design failed on another cloud's 333 messages a second
test('several thousand messages a second pass on SQS and drop on the basic queue', () => {
  assert.ok(loadOf('queue', 'queue', 'send', 5000).group.dropFraction > 0.9)
  const sqs = loadOf('aws.sqs', 'queue', 'send', 5000)
  assert.equal(sqs.group.dropFraction, 0)
  assert.equal(sqs.part.service, 'aws.sqs')
})

// Why the other direction: a lower limit must fail where the basic number passes, and be the number that is shown
test('Secret Manager drops reads the basic secret store takes', () => {
  const basic = loadOf('secrets', 'secrets', 'read', 5000)
  assert.equal(basic.group.dropFraction, 0)
  assert.equal(basic.part.service, undefined)
  const gcp = loadOf('gcp.secret-manager', 'secrets', 'read', 5000)
  assert.ok(gcp.group.dropFraction > 0.5)
  assert.equal(gcp.group.total, 1500)
  assert.equal(gcp.group.unit, 'secret reads/s per project')
})

// Why: two vendors' account quotas are two budgets; a basic part keeps the kind's pool and numbers
test('a service limit leaves the kind pool, a limit not listed stays in it', () => {
  const limit = (p, name) => partCapacity(table, p, name)
  const sqs = { capKind: 'queue', service: 'aws.sqs', sizes: {} }
  assert.equal(limit(sqs, 'messages_per_second').total, UNLIMITED)
  assert.equal(limit({ capKind: 'queue', sizes: {} }, 'messages_per_second').shareKey, 'pool:azure_service_bus_namespace:rate')
  assert.equal(limit(sqs, 'in_flight_messages').total, limit({ capKind: 'queue', sizes: {} }, 'in_flight_messages').total)
  const lambda = limit({ capKind: 'function', service: 'aws.lambda', sizes: {} }, 'account_max_environments')
  const basic = limit({ capKind: 'function', sizes: {} }, 'account_max_environments')
  assert.notEqual(lambda.shareKey, basic.shareKey)
  assert.deepEqual([lambda.total, basic.total], [1000, 250])
})

// Why one helper for the loader cases: each is a one-row file with one thing wrong, and the message must name it
const row = (over) => ({ name: 'messages_per_second', value: 5, unit: 'messages/s', scope: 'part', estimate: false, sources: [{ url: 'https://example.com', read_on: '2026-01-01', says: 'x' }], ...over })
const loadFails = (id, limit, where) =>
  assert.throws(
    () => withServices(capacity, { version: 1, services: { [id]: { limits: [limit] } } }, blocks),
    (e) => e instanceof HldLoadError && e.code === 'invalid_services' && e.problems.some((p) => where.test(`${p.where} ${p.message}`)),
  )

test('a wrong row is a load error', () => {
  loadFails('aws.sqz', row(), /not a component/)
  loadFails('aws.sqs', row({ name: 'queries_per_second' }), /not a limit of queue/)
  loadFails('aws.sqs', row({ sources: [] }), /sources/)
  loadFails('aws.sqs', row({ sources: [{ url: 'http://x', read_on: 'today', says: '' }] }), /sources/)
  loadFails('aws.sqs', row({ unit: 'KB/s' }), /measured differently/)
  loadFails('aws.sqs', row({ value: undefined }), /value/)
  loadFails('aws.sqs', row({ unlimited: true }), /unlimited/)
  loadFails('aws.sqs', row({ estimate: true }), /basis/)
  loadFails('aws.sqs', row({ scope: 'account', shared_pool: 'azure_service_bus_namespace' }), /is a pool of capacity\.yaml/)
})

// Why: a row's own shared_pool is one budget for the services that name it, at the lowest of their values
test('services may share a pool of their own', () => {
  const pooled = (value) => ({ limits: [row({ value, scope: 'account', shared_pool: 'own' })] })
  const built = withServices(capacity, { version: 1, services: { 'aws.sqs': pooled(9), 'gcp.cloud-tasks': pooled(7) } }, blocks)
  assert.equal(partCapacity(built, { capKind: 'queue', service: 'aws.sqs', sizes: {} }, 'messages_per_second').total, 7)
})
