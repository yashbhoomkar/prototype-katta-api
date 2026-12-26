// Runs the OpenSearch twin cases on our search simulator, shaped like scripts/twin-record-opensearch.py.
const fs = require('node:fs')
const { isDeepStrictEqual } = require('node:util')
const YAML = require('yaml')
const { caseFiles, recordedPath } = require('../cases')
const { runWorld, searchPart, getPythonRuntime } = require('../../judge2LldKit')

// Why the program is one fixed Python text with the case as JSON: the case runs exactly as a reader's handler would
const PROGRAM = `from katta import search, TransportError
import json
es = search("r")

def shape(name, got):
    if name == "search":
        out = {}
        hits = got.get("hits", {})
        if "total" in hits:
            out["total"] = [hits["total"]["value"], hits["total"]["relation"]]
        out["hits"] = [[h["_id"], h.get("_source"), h.get("sort"), h.get("highlight")] for h in hits.get("hits", [])]
        if "aggregations" in got:
            out["aggregations"] = got["aggregations"]
        return out
    if name in ("index", "create", "delete", "update"):
        return {"result": got["result"], "version": got["_version"]}
    if name == "get":
        return {"found": got["found"], "version": got["_version"], "source": got["_source"]}
    if name == "count":
        return {"count": got["count"]}
    if name == "mget":
        return [[d["_id"], d["found"], d.get("_source")] for d in got["docs"]]
    if name == "bulk":
        return {"errors": got["errors"],
                "items": [[op, x["status"], x.get("result"), (x.get("error") or {}).get("type")]
                          for item in got["items"] for op, x in item.items()]}
    if name == "delete_by_query":
        return {"deleted": got["deleted"]}
    if name == "exists":
        return bool(got)
    return "ok"

def call(name, kw):
    method = es
    for part in name.split("."):
        method = getattr(method, part)
    if kw.get("body") is None:
        kw.pop("body", None)
    return shape(name, method(**kw))

def handle():
    case = json.loads(CASE)
    for name, kw in case["setup"]:
        call(name, kw)
    out = []
    for name, kw in case["steps"]:
        try:
            out.append(call(name, kw))
        except TransportError as e:
            out.append({"error": type(e).__name__, "status": e.status_code})
        except Exception as e:
            out.append({"error": type(e).__name__})
    return out
`

async function ours(c) {
  const fields = Object.fromEntries(Object.entries(c.fields).map(([f, type]) => [f, { type }]))
  const interval = c.refresh_interval === '-1' ? -1 : c.refresh_interval
  const file = YAML.stringify({ indexes: { r: { fields, refresh_interval: interval } } })
  const code = `CASE = ${JSON.stringify(JSON.stringify({ setup: c.setup, steps: c.steps }))}\n${PROGRAM}`
  const { trace, result } = await runWorld({ code, parts: [searchPart('es', file)] })
  if (!result.ok || trace.error) return [{ error: 'WorldRefused', message: JSON.stringify(result.violations || trace.error).slice(0, 300) }]
  return trace.response
}

// Why through JSON: a Python float such as 4.0 and the recorder's 4.0 must compare as the same JSON number.
// Why six digits: Lucene's scores are 32-bit numbers, so only that much of a score can agree.
const plain = (v) => JSON.parse(JSON.stringify(v ?? null), (_, x) => (typeof x === 'number' && !Number.isInteger(x) ? Number(x.toPrecision(6)) : x))

async function run() {
  const rows = []
  for (const file of caseFiles('opensearch')) {
    const cases = JSON.parse(fs.readFileSync(file, 'utf8'))
    const recorded = JSON.parse(fs.readFileSync(recordedPath(file), 'utf8')).cases
    for (const c of cases) {
      const real = plain(recorded[c.name] || [])
      const got = plain(await ours(c))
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

// Why: `node test/twins/opensearch/ours.js [case]` prints what differs while fixing
if (require.main === module) {
  getPythonRuntime().then(() => module.exports.compare()).then((all) => {
    const bad = all.filter((r) => r.steps.length && (!process.argv[2] || r.case.startsWith(process.argv[2])))
    for (const r of bad) console.log(r.case, r.steps.join(','), '\n  real', JSON.stringify(r.real).slice(0, 300), '\n  ours', JSON.stringify(r.ours).slice(0, 300))
    console.log(`${all.length} cases, ${bad.length} differ, ${all.reduce((n, r) => n + r.expected, 0)} steps, ${bad.reduce((n, r) => n + r.steps.length, 0)} differ`)
    process.exit(0)
  })
}
