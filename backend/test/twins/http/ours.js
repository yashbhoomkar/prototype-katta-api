// HTTP twin: our server part and the reader's http client against FastAPI under uvicorn called with httpx.
const fs = require('node:fs')
const path = require('node:path')
const { isDeepStrictEqual } = require('node:util')
const { stepsProgram, indent } = require('../pyCases')

const read = (name) => fs.readFileSync(path.join(__dirname, name), 'utf8')
const HELPERS = fs.readFileSync(path.join(__dirname, '../cloud_helpers.py'), 'utf8')

async function compare() {
  const { runWorld } = require('../../judge2LldKit')
  const recorded = JSON.parse(read('cases.recorded.json')).cases
  const rows = []
  for (const c of JSON.parse(read('cases.json'))) {
    const code = `from katta import http\nc = http("api")\nOTHER = "http://other"\n${HELPERS}\ndef handle():\n    out = []\n${indent(stepsProgram(c.steps), 4)}\n    return out\n`
    const parts = ['api', 'other'].map((name) => ({ name, kind: 'server', file: `${name}.py` }))
    const { result, trace } = await runWorld({ code, parts, extraFiles: { 'api.py': read('routes.py'), 'other.py': read('routes.py') } })
    // Why a value, not a throw: a case our world cannot run at all is a difference to list
    const ours = !result.ok || !trace.response ? c.steps.map(() => ({ error: 'WorldRefused', message: JSON.stringify(result.violations || trace.error) })) : trace.response
    const real = recorded[c.name] || []
    const steps = c.steps.map((_, n) => n).filter((n) => !isDeepStrictEqual(real[n], ours[n]))
    rows.push({ case: c.name, steps, real: steps.map((n) => real[n]), ours: steps.map((n) => ours[n]), recorded: real.length, expected: c.steps.length })
  }
  return rows
}

module.exports = { compare }
