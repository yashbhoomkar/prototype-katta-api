// The two twin tests of one product folder (mongodb, queues ...), the same rule as judge2-lld-twins.test.js.
const { test, before } = require('node:test')
const assert = require('node:assert')
const fs = require('node:fs')
const path = require('node:path')
const YAML = require('yaml')
const { getPythonRuntime } = require('../judge2LldKit')

const KINDS = new Set(['bug', 'missing', 'on_purpose'])

function twinTests(product, compare) {
  before(async () => { await getPythonRuntime() })
  let rows
  const all = () => (rows ||= compare())

  // Why both directions fail: an unlisted difference is a new bug, and a listed one that is gone would hide a regression
  test(`${product}: ours differs from the real product only where differences.yaml says so`, async () => {
    const listed = YAML.parse(fs.readFileSync(path.join(__dirname, product, 'differences.yaml'), 'utf8')) || []
    const key = (d) => `${d.case} @ ${d.steps.join(',')}`
    assert.deepStrictEqual(listed.map(key).sort(), (await all()).filter((r) => r.steps.length).map(key).sort())
    for (const d of listed) assert.ok(KINDS.has(d.kind) && d.real && d.ours, `${d.case}: kind, real and ours are required`)
  })

  // Why: a recording made for other cases would compare nothing and still pass
  test(`${product}: every case has a recording with a result for each step`, async () => {
    for (const r of await all()) assert.strictEqual(r.recorded, r.expected, `${r.case}; record it again`)
  })
}

module.exports = { twinTests }
