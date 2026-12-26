// Runs the vector twin cases on our vector simulator, shaped like scripts/twin-record-qdrant.py.
const fs = require('node:fs')
const { isDeepStrictEqual } = require('node:util')
const YAML = require('yaml')
const { caseFiles, recordedPath } = require('../cases')
const { runWorld, vectorPart, getPythonRuntime } = require('../../judge2LldKit')

// Why the program is one fixed Python text with the case as JSON: the case runs exactly as a reader's handler would
const PROGRAM = `from katta import vector
import json
x = vector("v").Index("x")

def near(v):
    return round(float(v), 4)

def run_step(op, kw):
    if op == "upsert":
        return {"upserted_count": x.upsert(**kw)["upserted_count"]}
    if op == "fetch":
        found = x.fetch(**kw)["vectors"]
        return {k: {"values": [near(n) for n in v["values"]], "metadata": v["metadata"]} for k, v in found.items()}
    if op == "delete":
        x.delete(**kw)
        return {}
    out = []
    for m in x.query(**kw)["matches"]:
        row = [m["id"], near(m["score"])]
        if kw.get("include_metadata"):
            row.append(m["metadata"])
        if kw.get("include_values"):
            row.append([near(n) for n in m["values"]])
        out.append(row)
    return out

def handle():
    case = json.loads(CASE)
    for op, kw in case["setup"]:
        run_step(op, kw)
    out = []
    for op, kw in case["steps"]:
        try:
            out.append(run_step(op, kw))
        except Exception:
            out.append({"error": True})
    return out
`

async function ours(c) {
  const file = YAML.stringify({ collections: { x: { dimension: 3, metric: c.metric } } })
  const code = `CASE = ${JSON.stringify(JSON.stringify({ setup: c.setup, steps: c.steps }))}\n${PROGRAM}`
  const { trace, result } = await runWorld({ code, parts: [vectorPart('v', file)] })
  if (!result.ok || trace.error) return [{ error: 'WorldRefused', message: JSON.stringify(result.violations || trace.error).slice(0, 300) }]
  return trace.response
}

// Why through JSON: a Python float such as 1.0 and the recorder's 1.0 must compare as the same JSON number
const plain = (v) => JSON.parse(JSON.stringify(v ?? null))

async function run() {
  const rows = []
  for (const file of caseFiles('qdrant')) {
    const cases = JSON.parse(fs.readFileSync(file, 'utf8'))
    const recorded = JSON.parse(fs.readFileSync(recordedPath(file), 'utf8')).cases
    for (const c of cases) {
      const real = (recorded[c.name] || []).map(plain)
      const got = (await ours(c)).map(plain)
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

// Why: `node test/twins/qdrant/ours.js [case]` prints what differs while fixing
if (require.main === module) {
  getPythonRuntime().then(() => module.exports.compare()).then((all) => {
    const bad = all.filter((r) => r.steps.length && (!process.argv[2] || r.case.startsWith(process.argv[2])))
    for (const r of bad) r.steps.forEach((s, i) => console.log(r.case, s, '\n  real', JSON.stringify(r.real[i]).slice(0, 300), '\n  ours', JSON.stringify(r.ours[i]).slice(0, 300)))
    console.log(`${all.length} cases, ${bad.length} differ, ${all.reduce((n, r) => n + r.expected, 0)} steps, ${bad.reduce((n, r) => n + r.steps.length, 0)} differ`)
    process.exit(0)
  })
}
