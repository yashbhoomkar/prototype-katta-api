// AWS Lambda twin: our function part invoked with boto3 against what AWS's runtime image answered.
const fs = require('node:fs')
const path = require('node:path')
const { isDeepStrictEqual } = require('node:util')
const { caseFiles, recordedPath, stepsProgram, indent } = require('../pyCases')

const read = (name) => fs.readFileSync(path.join(__dirname, name), 'utf8')
const HELPERS = fs.readFileSync(path.join(__dirname, '../cloud_helpers.py'), 'utf8')
const HEAD = `${read('ours.py')}\n\n${read('common.py')}\n${HELPERS}`

// Why not cloudCompare: each case brings the function's own source, which is a file of the design
async function compare() {
  const { runWorld } = require('../../judge2LldKit')
  const rows = []
  for (const file of caseFiles('aws-lambda')) {
    const recorded = JSON.parse(fs.readFileSync(recordedPath(file), 'utf8')).cases
    for (const c of JSON.parse(fs.readFileSync(file, 'utf8'))) {
      const code = `${HEAD}\ndef handle():\n    out = []\n${indent(stepsProgram(c.steps), 4)}\n    return out\n`
      const part = { name: 'fn', kind: 'function', file: 'fn.py', component: 'aws.lambda', ...(c.timeout && { timeout_seconds: c.timeout }) }
      const { trace, result } = await runWorld({ code, parts: [part], extraFiles: { 'fn.py': c.code } })
      const ours = !result.ok || trace.error ? c.steps.map(() => ({ error: 'WorldRefused', message: JSON.stringify(result.violations || trace.error) })) : trace.response
      const real = recorded[c.name] || []
      const steps = c.steps.map((_, n) => n).filter((n) => !isDeepStrictEqual(real[n], ours[n]))
      rows.push({ case: c.name, steps, real: steps.map((n) => real[n]), ours: steps.map((n) => ours[n]), recorded: real.length, expected: c.steps.length })
    }
  }
  return rows
}

module.exports = { compare }
