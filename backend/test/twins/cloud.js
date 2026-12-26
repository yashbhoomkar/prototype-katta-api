// Twin cases of the cloud services: each step is the same Python text for the provider's own emulator (recorded by
// scripts/twin-record-cloud.py) and for our simulator. A product folder holds only what differs: how the clients are
// made (ours.py, real.py), the parts on the canvas (ours.js) and the cases.
const fs = require('node:fs')
const path = require('node:path')
const { stepsProgram, compareWith, indent } = require('./pyCases')

const HELPERS = fs.readFileSync(path.join(__dirname, 'cloud_helpers.py'), 'utf8')

// Why one world per case: nothing one case stored may change what another one reads
function cloudCompare(product, partsOf, shared = '') {
  const setup = fs.readFileSync(path.join(__dirname, product, 'ours.py'), 'utf8')
  return () => compareWith(product, async (c) => {
    const { runWorld } = require('../judge2LldKit')
    const code = `${setup}\n\n${shared}\n${HELPERS}\ndef handle():\n    out = []\n${indent(stepsProgram(c.steps), 4)}\n    return out\n`
    const { trace, result } = await runWorld({ code, parts: partsOf(c) })
    // Why a value, not a throw: a case our world cannot run at all is a difference to list, not a broken test
    if (!result.ok || trace.error) return c.steps.map(() => ({ error: 'WorldRefused', message: JSON.stringify(result.violations || trace.error) }))
    return trace.response
  })
}

module.exports = { cloudCompare }
