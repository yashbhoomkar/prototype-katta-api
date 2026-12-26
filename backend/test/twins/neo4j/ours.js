// Runs the Neo4j twin cases on our graph simulator. The steps are the very Python the recorder runs (steps.py).
const fs = require('node:fs')
const path = require('node:path')
const { isDeepStrictEqual } = require('node:util')
const YAML = require('yaml')
const { caseFiles, recordedPath } = require('../cases')
const { runWorld, graphPart, getPythonRuntime } = require('../../judge2LldKit')

const STEPS = fs.readFileSync(path.join(__dirname, 'steps.py'), 'utf8')

async function ours(c) {
  const file = YAML.stringify({ constraints: c.constraints.map(([label, property]) => ({ label, property })) })
  // Why the classes are taken from a first answer: reader code cannot import the part's result classes by name
  const code = `from katta import graph
import json
g = graph("g")
probe = g.session().run("CREATE (a:Probe)-[r:P]->(b:Probe) RETURN a, r").single()
Node, Relationship = type(probe["a"]), type(probe["r"])
g.session().run("MATCH (n:Probe) DETACH DELETE n")
${STEPS}
def handle():
    return run_case(json.loads(${JSON.stringify(JSON.stringify({ setup: c.setup, steps: c.steps }))}))
`
  const { trace, result } = await runWorld({ code, parts: [graphPart('g', file)] })
  // Why a value, not a throw: a case our world cannot run at all is a difference to list, not a broken test
  if (!result.ok || trace.error) return [{ error: 'WorldRefused', message: JSON.stringify(result.violations || trace.error).slice(0, 300) }]
  return trace.response
}

// Why the code is dropped for syntax errors only by class: both name the class the reader's code catches
const comparable = (step) => JSON.parse(JSON.stringify(step ?? null))

async function run() {
  const rows = []
  for (const file of caseFiles('neo4j')) {
    const cases = JSON.parse(fs.readFileSync(file, 'utf8'))
    const recorded = JSON.parse(fs.readFileSync(recordedPath(file), 'utf8')).cases
    for (const c of cases) {
      const real = (recorded[c.name] || []).map(comparable)
      const got = (await ours(c)).map(comparable)
      const count = c.steps.length
      const steps = Array.from({ length: count }, (_, n) => n).filter((n) => !isDeepStrictEqual(real[n], got[n]))
      rows.push({ case: c.name, steps, real: steps.map((n) => real[n]), ours: steps.map((n) => got[n]), recorded: real.length, expected: count })
    }
  }
  return rows
}

// Why kept: both tests read the same rows, and our side is run only once
let rows
module.exports = { compare: () => (rows ||= run()) }

// Why: `node test/twins/neo4j/ours.js [case]` prints what differs while fixing
if (require.main === module) {
  getPythonRuntime().then(() => module.exports.compare()).then((all) => {
    const bad = all.filter((r) => r.steps.length && (!process.argv[2] || r.case.startsWith(process.argv[2])))
    for (const r of bad) r.steps.forEach((s, i) => console.log(r.case, s, '\n  real', JSON.stringify(r.real[i]).slice(0, 300), '\n  ours', JSON.stringify(r.ours[i]).slice(0, 300)))
    console.log(`${all.length} cases, ${bad.length} differ, ${all.reduce((n, r) => n + r.expected, 0)} steps, ${bad.reduce((n, r) => n + r.steps.length, 0)} differ`)
    process.exit(0)
  })
}
