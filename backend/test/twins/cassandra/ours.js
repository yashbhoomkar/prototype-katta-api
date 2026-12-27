// Runs the Cassandra twin cases on our wide-column simulator, shaped like scripts/twin-record-cassandra.py.
const fs = require('node:fs')
const { isDeepStrictEqual } = require('node:util')
const { caseFiles, recordedPath, shorten } = require('../cases')
const { runWorld, cqlPart } = require('../../judge2LldKit')

// Why the program is one fixed Python text with the case as JSON: the case runs exactly as a reader's handler would,
// and no case data has to be turned into Python source.
const PROGRAM = `from katta import cql, SimpleStatement, BatchStatement
import datetime
import uuid
import json
s = cql("ks")

def plain(v):
    if v is None or isinstance(v, (bool, str)):
        return v
    if isinstance(v, int):
        return v if abs(v) <= 2**53 else {"bigint": str(v)}
    if isinstance(v, float):
        return {"float": str(int(v)) if v == int(v) else repr(v)}
    if isinstance(v, datetime.datetime):
        return {"datetime": v.isoformat()}
    if isinstance(v, uuid.UUID):
        return {"uuid": str(v)}
    if isinstance(v, bytes):
        return {"bytes": v.hex()}
    if isinstance(v, dict):
        return {"map": [[plain(k), plain(x)] for k, x in v.items()]}
    return [plain(x) for x in v]

def value(v):
    if isinstance(v, list):
        return [value(x) for x in v]
    if isinstance(v, dict):
        if "$uuid" in v:
            return uuid.UUID(v["$uuid"])
        if "$dt" in v:
            return datetime.datetime(1970, 1, 1) + datetime.timedelta(milliseconds=v["$dt"])
        if "$bytes" in v:
            return bytes.fromhex(v["$bytes"])
        if "$tuple" in v:
            return tuple(v["$tuple"])
    return v

def table(rows):
    names = rows.column_names
    if names is None:
        return "ok"
    return {"columns": list(names), "rows": [[plain(x) for x in r] for r in rows.current_rows]}

def run_step(step):
    if "batch" in step:
        batch = BatchStatement()
        for text, params in step["batch"]:
            batch.add(SimpleStatement(text), value(params))
        return table(s.execute(batch))
    params = step.get("named")
    if params is None and "params" in step:
        params = [value(p) for p in step["params"]]
    if step.get("prepared"):
        return table(s.execute(s.prepare(step["cql"]).bind(params if params is not None else [])))
    if "fetch_size" in step:
        statement = SimpleStatement(step["cql"], fetch_size=step["fetch_size"])
        got = s.execute(statement, params)
        if step.get("iterate"):
            return [plain(r[0]) for r in got]
        pages = []
        while True:
            pages.append({"rows": [plain(r[0]) for r in got.current_rows], "more": bool(got.has_more_pages)})
            if not got.has_more_pages:
                return pages
            got = s.execute(statement, params, paging_state=got.paging_state)
    return table(s.execute(step["cql"], params))

def handle():
    case = json.loads(CASE)
    for text, params in case["setup"]:
        s.execute(text, None if params is None else [value(p) for p in params])
    out = []
    for step in case["steps"]:
        if "wait" in step:
            time.sleep(step["wait"] / 1000)
            continue
        try:
            out.append(run_step(step))
        except Exception as e:
            out.append({"error": type(e).__name__, "message": str(e)[:300]})
    return out
`

async function ours(c) {
  const code = `import time\nCASE = ${JSON.stringify(JSON.stringify({ setup: c.setup, steps: c.steps }))}\n${PROGRAM}`
  const { trace, result } = await runWorld({ code, parts: [cqlPart('ks', c.schema)] })
  // Why a value, not a throw: a case our world cannot run at all is a difference to list, not a broken test
  if (!result.ok || trace.error) return [{ error: 'WorldRefused', message: JSON.stringify(result.violations || trace.error).slice(0, 300) }]
  return shorten(trace.response)
}

// Why the message is dropped: Cassandra's names keyspaces, tables and columns in free text; the reader's code branches
// on the exception class. Why a set of names for ValueError: the driver's and ours may word it differently too.
const comparable = (step) => (step && step.error ? { error: step.error } : step)

async function run() {
  const rows = []
  for (const file of caseFiles('cassandra')) {
    const cases = JSON.parse(fs.readFileSync(file, 'utf8'))
    const recorded = JSON.parse(fs.readFileSync(recordedPath(file), 'utf8')).cases
    for (const c of cases) {
      const real = (recorded[c.name] || []).map(comparable)
      const got = (await ours(c)).map(comparable)
      const count = c.steps.filter((s) => !s.wait).length
      const steps = Array.from({ length: count }, (_, n) => n).filter((n) => !isDeepStrictEqual(real[n], got[n]))
      rows.push({ case: c.name, steps, real: steps.map((n) => real[n]), ours: steps.map((n) => got[n]), recorded: real.length, expected: count })
    }
  }
  return rows
}

// Why kept: both tests read the same rows, and our side is run only once
let rows
module.exports = { compare: () => (rows ||= run()) }

// Why: `node test/twins/cassandra/ours.js [case]` prints what differs while fixing
if (require.main === module) {
  require('../../judge2LldKit').getPythonRuntime().then(() => module.exports.compare()).then((all) => {
    const bad = all.filter((r) => r.steps.length && (!process.argv[2] || r.case.startsWith(process.argv[2])))
    for (const r of bad) console.log(r.case, r.steps.join(','), '\n  real', JSON.stringify(r.real).slice(0, 400), '\n  ours', JSON.stringify(r.ours).slice(0, 400))
    console.log(`${all.length} cases, ${bad.length} differ, ${all.reduce((n, r) => n + r.expected, 0)} steps, ${bad.reduce((n, r) => n + r.steps.length, 0)} differ`)
    process.exit(0)
  })
}
