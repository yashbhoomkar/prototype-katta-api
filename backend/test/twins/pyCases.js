// Twin cases written as Python (DynamoDB, Kafka): each step runs unchanged on the real client library (the recorder)
// and on our simulator (the test). Why a file of its own beside cases.js: its cases are redis-py calls and SQL text.
const fs = require('node:fs')
const path = require('node:path')
const { isDeepStrictEqual } = require('node:util')

const caseFiles = (product) => fs.readdirSync(path.join(__dirname, product))
  .filter((f) => f.endsWith('.json') && !f.endsWith('.recorded.json')).sort()
  .map((f) => path.join(__dirname, product, f))

const recordedPath = (file) => file.replace(/\.json$/, '.recorded.json')

const indent = (text, by) => text.split('\n').map((line) => ' '.repeat(by) + line).join('\n')

// A step is one expression, or a list of statements whose last line is the expression to record.
// Why one try per step: a real client carries on after an error, so the later steps must run.
// Why the error's code and not its message: a reader's code branches on the class and the code.
function stepsProgram(steps) {
  return steps.map((step) => {
    const lines = Array.isArray(step) ? step : [step]
    const body = [...lines.slice(0, -1), `out.append(plain(${lines.at(-1)}))`].join('\n')
    return `try:\n${indent(body, 4)}\nexcept Exception as e:\n    out.append(failure(e))`
  }).join('\n')
}

// One row per case: {case, steps: the numbers of the steps that differ, real, ours, recorded, expected}.
async function compareWith(product, runOurs) {
  const rows = []
  for (const file of caseFiles(product)) {
    const recorded = JSON.parse(fs.readFileSync(recordedPath(file), 'utf8')).cases
    for (const c of JSON.parse(fs.readFileSync(file, 'utf8'))) {
      const real = recorded[c.name] || []
      const ours = await runOurs(c)
      const steps = c.steps.map((_, n) => n).filter((n) => !isDeepStrictEqual(real[n], ours[n]))
      rows.push({ case: c.name, steps, real: steps.map((n) => real[n]), ours: steps.map((n) => ours[n]), recorded: real.length, expected: c.steps.length })
    }
  }
  return rows
}

// The two tests every product of this kind has. `file` holds the listed differences of the product.
function twinTests(product, compare, file) {
  const { test, before } = require('node:test')
  const assert = require('node:assert')
  const YAML = require('yaml')
  const { getPythonRuntime } = require('../judge2LldKit')
  let rows
  before(async () => {
    await getPythonRuntime()
    rows = await compare()
  })

  // Why both directions fail: an unlisted difference is a new bug, and a listed one that is gone would hide a regression.
  test(`${product}: ours differs from the real product only where ${path.basename(file)} says so`, () => {
    const doc = YAML.parse(fs.readFileSync(file, 'utf8')) || []
    // Why both shapes: a cloud product's file is keyed by the product's name, the others are a plain list
    const listed = Array.isArray(doc) ? doc : doc[product] || []
    // Why by case and step numbers: a new wrong answer inside an already listed case must not slip through
    const key = (d) => `${d.case} @ ${d.steps.join(',')}`
    assert.deepStrictEqual(listed.map(key).sort(), rows.filter((r) => r.steps.length).map(key).sort())
    for (const d of listed) assert.ok(['bug', 'missing', 'on_purpose'].includes(d.kind) && d.real && d.ours, `${d.case}: kind, real and ours are required`)
  })

  // Why: a recording made for other cases would compare nothing and still pass
  test(`${product}: every case has a recording with a result for each step`, () => {
    for (const r of rows) assert.strictEqual(r.recorded, r.expected, `${r.case}; run scripts/twin-record-${product}.js`)
  })
}

module.exports = { caseFiles, recordedPath, stepsProgram, compareWith, twinTests, indent }
