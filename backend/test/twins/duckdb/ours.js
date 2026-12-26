// Runs the DuckDB twin cases on our data warehouse, shaped like scripts/twin-record-duckdb.py.
const fs = require('node:fs')
const { isDeepStrictEqual } = require('node:util')
const { caseFiles, recordedPath } = require('../cases')
const { runWorld, warehousePart, getPythonRuntime } = require('../../judge2LldKit')

// Why the program is one fixed Python text with the case as JSON: the case runs exactly as a reader's handler would
const PROGRAM = `from katta import warehouse
import datetime
import decimal
import json
w = warehouse("w")

def plain(v):
    if isinstance(v, datetime.datetime):
        return str(v)
    if isinstance(v, datetime.date):
        return str(v)
    if isinstance(v, (decimal.Decimal, float)):
        return {"number": round(float(v), 6)}
    return v

def run_step(step):
    if step[0] == "load":
        w.load_rows(step[1], step[2])
        return "ok"
    return [{k: plain(v) for k, v in row.items()} for row in w.query(*step[1:])]

def handle():
    case = json.loads(CASE)
    for step in case["setup"]:
        run_step(step)
    out = []
    for step in case["steps"]:
        try:
            out.append(run_step(step))
        except Exception:
            out.append({"error": True})
    return out
`

async function ours(c) {
  const code = `CASE = ${JSON.stringify(JSON.stringify({ setup: c.setup, steps: c.steps }))}\n${PROGRAM}`
  const { trace, result } = await runWorld({ code, parts: [warehousePart('w', c.schema)] })
  if (!result.ok || trace.error) return [{ error: 'WorldRefused', message: JSON.stringify(result.violations || trace.error).slice(0, 300) }]
  return trace.response
}

// Why through JSON: both sides' answers are compared as plain JSON values
const plain = (v) => JSON.parse(JSON.stringify(v ?? null))

async function run() {
  const rows = []
  for (const file of caseFiles('duckdb')) {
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

// Why: `node test/twins/duckdb/ours.js [case]` prints what differs while fixing
if (require.main === module) {
  getPythonRuntime().then(() => module.exports.compare()).then((all) => {
    const bad = all.filter((r) => r.steps.length && (!process.argv[2] || r.case.startsWith(process.argv[2])))
    for (const r of bad) r.steps.forEach((s, i) => console.log(r.case, s, '\n  real', JSON.stringify(r.real[i]).slice(0, 330), '\n  ours', JSON.stringify(r.ours[i]).slice(0, 330)))
    console.log(`${all.length} cases, ${bad.length} differ, ${all.reduce((n, r) => n + r.expected, 0)} steps, ${bad.reduce((n, r) => n + r.steps.length, 0)} differ`)
    process.exit(0)
  })
}
