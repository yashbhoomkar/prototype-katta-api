// Shared by the front parts' twins: each case runs as one trusted Python program over the parts themselves (no reader
// code is needed to drive a balancer), and is compared step by step with what the real product answered.
const fs = require('node:fs')
const path = require('node:path')
const { isDeepStrictEqual } = require('node:util')
const { front, getPythonRuntime } = require('../judge2LldKit')
const { caseFiles, recordedPath } = require('./cases')

// Why `expect` for a docs case: no product on this machine does what the cloud documents, so the case carries the
// answer with its link and sentence, and the test holds our part to it
const expectedOf = (c, recorded) => (c.source === 'docs' ? c.expect : recorded[c.name]) || []

// `program` is Python that defines run(case) -> one answer per step
function twin(product, program) {
  async function run() {
    await getPythonRuntime()
    const rows = []
    for (const file of caseFiles(product)) {
      const cases = JSON.parse(fs.readFileSync(file, 'utf8'))
      const live = cases.some((c) => c.source !== 'docs')
      const recorded = live ? JSON.parse(fs.readFileSync(recordedPath(file), 'utf8')).cases : {}
      for (const c of cases) {
        if (c.source === 'docs' && !(c.link && c.sentence)) throw new Error(`${c.name}: a docs case needs link and sentence`)
        const real = expectedOf(c, recorded)
        const got = await front(`${program}\njson.loads(json.dumps(run(json.loads(${JSON.stringify(JSON.stringify(c))}))))`)
        const steps = c.steps.map((_, n) => n).filter((n) => !isDeepStrictEqual(real[n], got[n]))
        rows.push({ case: c.name, steps, real: steps.map((n) => real[n]), ours: steps.map((n) => got[n]), recorded: real.length, expected: c.steps.length })
      }
    }
    return rows
  }
  // Why kept: both tests read the same rows, and our side is run only once
  let rows
  return { compare: () => (rows ||= run()) }
}

// Why: `node test/twins/<product>/ours.js` prints what differs while fixing
function main(mod, product) {
  mod.compare().then((all) => {
    const bad = all.filter((r) => r.steps.length)
    for (const r of bad) console.log(`${r.case} [${r.steps}]\n  real ${JSON.stringify(r.real)}\n  ours ${JSON.stringify(r.ours)}`)
    console.log(`${product}: ${all.length} cases, ${bad.length} differ`)
    process.exit(0)
  })
}

module.exports = { twin, main, path }
