// Runs the InfluxDB twin cases on our time-series simulator, shaped like scripts/twin-record-influxdb.py.
const fs = require('node:fs')
const { isDeepStrictEqual } = require('node:util')
const { caseFiles, recordedPath } = require('../cases')
const { runWorld, timeseriesPart, getPythonRuntime } = require('../../judge2LldKit')

// Why the program is one fixed Python text with the case as JSON: the case runs exactly as a reader's handler would
const PROGRAM = `from katta import timeseries, Point, ApiException
import datetime
import json
db = timeseries("t")
# Why from the clock: the same whole hour two hours back as the recorder's
BASE = datetime.datetime.now(datetime.timezone.utc).replace(minute=0, second=0, microsecond=0) - datetime.timedelta(hours=2)

def at(seconds):
    return BASE + datetime.timedelta(seconds=seconds)

def number(v):
    return {"float": repr(round(v, 9))} if isinstance(v, float) else v

def run_step(step):
    if step[0] == "write":
        batch = []
        for p in step[2]:
            point = Point(p["measurement"])
            for k, v in p["tags"].items():
                point.tag(k, v)
            for k, v in p["fields"].items():
                point.field(k, v)
            batch.append(point.time(at(p["time"])))
        db.write(step[1], batch)
        return "ok"
    bucket, measurement, start, stop, kw = step[1:]
    out = []
    for r in db.query(bucket, measurement, at(start), stop=at(stop), **kw):
        v = r.values
        tags = {k: x for k, x in v.items() if not k.startswith("_")}
        when = int((v["_time"] - BASE).total_seconds()) if "_time" in v else None
        out.append([v["_field"], tags, when, number(v["_value"])])
    return out

def handle():
    out = []
    for step in json.loads(CASE)["steps"]:
        try:
            out.append(run_step(step))
        except ApiException as e:
            out.append({"error": "ApiException", "status": e.status})
        except Exception as e:
            out.append({"error": type(e).__name__})
    return out
`

// Why the case's own line of the file, not the parsed object: JavaScript would turn 1.0 into 1, and a whole number and
// a float are two field types
async function ours(line) {
  const code = `CASE = ${JSON.stringify(line)}\n${PROGRAM}`
  const { trace, result } = await runWorld({ code, parts: [timeseriesPart('t', 'buckets:\n  b: {}\n  short: {retention: 1d}\n')] })
  if (!result.ok || trace.error) return [{ error: 'WorldRefused', message: JSON.stringify(result.violations || trace.error).slice(0, 300) }]
  return trace.response
}

// Why through JSON: both sides' answers are compared as plain JSON values
const plain = (v) => JSON.parse(JSON.stringify(v ?? null))

async function run() {
  const rows = []
  for (const file of caseFiles('influxdb')) {
    const lines = fs.readFileSync(file, 'utf8').split('\n').filter((l) => l.startsWith('{')).map((l) => l.replace(/,$/, ''))
    const recorded = JSON.parse(fs.readFileSync(recordedPath(file), 'utf8')).cases
    for (const line of lines) {
      const c = JSON.parse(line)
      const real = (recorded[c.name] || []).map(plain)
      const got = (await ours(line)).map(plain)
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

// Why: `node test/twins/influxdb/ours.js [case]` prints what differs while fixing
if (require.main === module) {
  getPythonRuntime().then(() => module.exports.compare()).then((all) => {
    const bad = all.filter((r) => r.steps.length && (!process.argv[2] || r.case.startsWith(process.argv[2])))
    for (const r of bad) r.steps.forEach((s, i) => console.log(r.case, s, '\n  real', JSON.stringify(r.real[i]).slice(0, 330), '\n  ours', JSON.stringify(r.ours[i]).slice(0, 330)))
    console.log(`${all.length} cases, ${bad.length} differ, ${all.reduce((n, r) => n + r.expected, 0)} steps, ${bad.reduce((n, r) => n + r.steps.length, 0)} differ`)
    process.exit(0)
  })
}
