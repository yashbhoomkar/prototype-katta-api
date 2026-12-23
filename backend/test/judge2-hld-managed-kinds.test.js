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
