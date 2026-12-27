// tests: twin tests (42-COMPONENT-ALGORITHMS.md section C). The cases of twins/ run on our simulator and are compared
// with what the real Redis and PostgreSQL answered (scripts/twin-record.js); no real product is needed here.
// Why both directions fail: an unlisted difference is a new bug, and a listed one that is gone would hide a regression.
const { test, before } = require('node:test')
const assert = require('node:assert')
const fs = require('node:fs')
const path = require('node:path')
const YAML = require('yaml')
const { PRODUCTS } = require('./twins/cases')
const { compare } = require('./twins/ours')
const { getPythonRuntime } = require('./judge2LldKit')

before(async () => { await getPythonRuntime() })

const LISTED = YAML.parse(fs.readFileSync(path.join(__dirname, 'twins/differences.yaml'), 'utf8'))
const KINDS = new Set(['bug', 'missing', 'on_purpose'])

for (const product of PRODUCTS) {
  test(`${product}: ours differs from the real product only where differences.yaml says so`, async () => {
    const found = await compare(product)
    const listed = LISTED[product] || []
    // Why by case and step numbers: a new wrong answer inside an already listed case must not slip through
    const key = (d) => `${d.case} @ ${d.steps.join(',')}`
    const real = found.filter((r) => r.steps.length).map(key).sort()
    assert.deepStrictEqual(listed.map(key).sort(), real)
    for (const d of listed) assert.ok(KINDS.has(d.kind) && d.real && d.ours, `${d.case}: kind, real and ours are required`)
  })
}

// Why found by folder: a product with its own ours.js and differences.yaml is added by adding its folder, so work on two
// products never edits the same lines here
for (const product of fs.readdirSync(path.join(__dirname, 'twins'))) {
  const dir = path.join(__dirname, 'twins', product)
  if (!fs.existsSync(path.join(dir, 'ours.js'))) continue
  // Why skipped: a product with a test file of its own (judge2-lld-twins-<product>.test.js) is compared there
  if (fs.existsSync(path.join(__dirname, `judge2-lld-twins-${product}.test.js`))) continue
  test(`${product}: ours differs from the real product only where its differences.yaml says so`, async () => {
    const found = await require(path.join(dir, 'ours.js')).compare()
    const listed = YAML.parse(fs.readFileSync(path.join(dir, 'differences.yaml'), 'utf8'))[product] || []
    const key = (d) => `${d.case} @ ${d.steps.join(',')}`
    assert.deepStrictEqual(listed.map(key).sort(), found.filter((r) => r.steps.length).map(key).sort())
    for (const d of listed) assert.ok(KINDS.has(d.kind) && d.real && d.ours, `${d.case}: kind, real and ours are required`)
    for (const r of found) assert.strictEqual(r.recorded, r.expected, `${product}: ${r.case}; record it again`)
  })
}

// Why: a recording made for other cases would compare nothing and still pass
test('every case has a recording with a step result for each step', async () => {
  for (const product of PRODUCTS) {
    for (const r of await compare(product)) assert.strictEqual(r.recorded, r.expected, `${product}: ${r.case}; run scripts/twin-record.js`)
  }
})
