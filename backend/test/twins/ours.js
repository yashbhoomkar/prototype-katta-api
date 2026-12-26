// Runs the twin cases on our simulator and compares each step with the recording.
const fs = require('node:fs')
const { isDeepStrictEqual } = require('node:util')
const { caseFiles, recordedPath, shorten } = require('./cases')
const { runWorld, cachePart, getPythonRuntime, loadLatencyTable } = require('../judge2LldKit')
const { splitStatements } = require('../../judge2/lld/load/sqlStatements')

// Why written as Python source: the case then runs exactly as a reader's handler would (the sandbox has no getattr
// tricks to rely on).
function py(v) {
  if (v === null) return 'None'
  if (typeof v === 'boolean') return v ? 'True' : 'False'
  if (typeof v === 'number') return String(v)
  if (typeof v === 'string') return JSON.stringify(v)
  if (Array.isArray(v)) return `[${v.map(py).join(', ')}]`
  if (v.repeat) return `(${py(v.repeat[0])} * ${v.repeat[1]})`
  return `{${Object.entries(v).map(([k, x]) => `${py(k)}: ${py(x)}`).join(', ')}}`
}

// Why floats and sets are tagged: JSON would turn 1.0 into 1 and lose the type the reader's code sees.
const REDIS_HEAD = `from katta import redis
import time
r = redis("cache")

def plain(v):
    if isinstance(v, bool) or v is None or isinstance(v, (int, str)):
        return v
    if isinstance(v, float):
        if v in (float("inf"), float("-inf")):
            return {"float": "inf" if v > 0 else "-inf"}
        return {"float": str(int(v)) if v == int(v) and abs(v) < 1e21 else repr(v)}
    if isinstance(v, dict):
        return {k: plain(x) for k, x in v.items()}
    if isinstance(v, set):
        return sorted(plain(x) for x in v)
    return [plain(x) for x in v]
`

// Why sorted: the order of keys and of set members is not promised by Redis, so both sides sort them
const UNORDERED = new Set(['keys', 'scan_iter'])

// Why one try per step: a real client carries on after a command error, so the later steps must run.
function redisProgram(c) {
  const lines = ['def handle():', '    out = []']
  const pipes = new Set()
  for (const step of c.steps) {
    if (step.wait) {
      lines.push(`    time.sleep(${step.wait / 1000})`)
      continue
    }
    const [name, ...args] = step.call
    const all = [...args.map(py), ...Object.entries(step.kw || {}).map(([k, v]) => `${k}=${py(v)}`)]
    let body
    if (name === 'pipeline') {
      body = ['        p = r.pipeline()', ...args[0].map(([method, ...a]) => `        p.${method}(${a.map(py).join(', ')})`), '        out.append(plain(p.execute()))']
    } else if (step.p) {
      if (!pipes.has(step.p)) lines.push(`    ${step.p} = r.pipeline(transaction=${py(step.transaction !== false)})`)
      pipes.add(step.p)
      // Why the marker: a queued command answers with the pipeline itself, which has no value to compare
      body = [`        got = ${step.p}.${name}(${all.join(', ')})`, `        out.append("queued" if got is ${step.p} else plain(got))`]
    } else if (name === 'scan') {
      body = [`        got = r.scan(${all.join(', ')})`, '        out.append([got[0], sorted(got[1])])']
    } else if (name === 'sscan') {
      body = [`        got = r.sscan(${all.join(', ')})`, '        out.append([got[0], sorted(got[1])])']
    } else {
      const call = `r.${name}(${all.join(', ')})`
      body = [`        out.append(plain(${UNORDERED.has(name) ? `sorted(${call})` : call}))`]
    }
    lines.push('    try:', ...body,
      '    except Exception as e:', '        out.append({"error": type(e).__name__, "message": str(e)})')
  }
  return `${REDIS_HEAD}\n${lines.join('\n')}\n    return out\n`
}

async function oursRedis(c) {
  const config = {}
  if (c.maxmemory) config.maxmemory = c.maxmemory
  if (c.policy) config['maxmemory-policy'] = c.policy
  const { trace, result } = await runWorld({ code: redisProgram(c), parts: [cachePart('cache', config)] })
  // Why a value, not a throw: a case our world cannot run at all is a difference to list, not a broken test
  if (!result.ok || trace.error) return [{ error: 'WorldRefused', message: JSON.stringify(result.violations || trace.error) }]
  return shorten(trace.response)
}

// SQL errors are compared by SQLSTATE only, Redis errors by class and message. Why: PostgreSQL names constraints and
// values in its messages and the reader's code branches on the SQLSTATE; for Redis the message is all that tells two
// ResponseErrors apart.

// Why the part is driven directly with two sessions: that is how race.py holds one request while another runs, and it
// lets the case decide the order of the statements.
const SQL_HARNESS = `
import json, datetime, decimal, uuid
from katta.clock import Clock
from katta.rand import Rand
from katta.parts.base import PartEnv, Request, CallContext, Session
from katta.parts.registry import part_class
from katta.parts.sql_race import Race, RaceWait
import katta.parts

def plain(v):
    if v is None or isinstance(v, (bool, str)):
        return v
    if isinstance(v, int):
        return v if abs(v) <= 2**53 else {"bigint": str(v)}
    if isinstance(v, float):
        if v != v or v in (float("inf"), float("-inf")):
            return {"float": str(v)}
        return {"float": str(int(v)) if v == int(v) and abs(v) < 1e21 else repr(v)}
    if isinstance(v, decimal.Decimal):
        return {"decimal": str(v)}
    if isinstance(v, datetime.datetime):
        return {"datetime": v.isoformat()}
    if isinstance(v, datetime.date):
        return {"date": v.isoformat()}
    if isinstance(v, uuid.UUID):
        return {"uuid": str(v)}
    if isinstance(v, (bytes, memoryview)):
        return {"bytes": bytes(v).hex()}
    if isinstance(v, dict):
        return {k: plain(x) for k, x in v.items()}
    return [plain(x) for x in v]

def failure(e):
    return {"error": getattr(e, "sqlstate", None) or type(e).__name__}

def run_case(case, lat):
    try:
        part = part_class("sql-database")("db", {"name": "db", "kind": "sql-database", "file": "db.sql",
                                                 "statements": case["statements"]},
                                          PartEnv(Clock(), Rand(1), lat, datetime.datetime, datetime.date))
    except Exception as e:
        return [{"error": "SchemaRefused", "message": str(e)}]
    clock = part._clock
    sessions = {"a": Session((1, 0), None), "b": Session((2, 0), None)}
    blocks = {"a": [], "b": []}

    def call(name, op, args):
        ctx = CallContext(clock, part._stream)
        ctx.session = sessions[name]
        return part.handle(Request(op, args, {}), ctx)

    for text, params in case["setup"]:
        call("a", "execute", (text, params))
    race = None
    if any(step.get("s") == "b" for step in case["steps"]):
        race = Race()
        part.begin_race(race)

    def attempt(name, step):
        if race is not None:
            race.pausable = sessions[name].key
        try:
            if "tx" not in step:
                reply = call(name, "execute", (step["sql"], step.get("params")))
                columns = reply["columns"]
                return {"columns": columns, "rows": None if columns is None else plain(reply["rows"]),
                        "rowcount": reply["rowcount"]}
            if step["tx"] == "begin":
                blocks[name].append(call(name, "enter", ())["token"])
            elif blocks[name]:
                token = blocks[name][-1]
                call(name, "exit", (token, step["tx"] == "commit"))
                blocks[name].pop()
            return "ok"
        except RaceWait:
            raise
        except Exception as e:
            if step.get("tx") in ("commit", "rollback") and blocks[name]:
                blocks[name].pop()
            return failure(e)

    out, waiting = [], {}
    for step in case["steps"]:
        if "wait" in step:
            clock.advance(step["wait"])
            continue
        name, index = step.get("s", "a"), len(out)
        if name in waiting:
            # The real session was free to go on here, ours is still stuck: say so and drop the step
            out.append({"error": "still waiting"})
            continue
        try:
            out.append(attempt(name, step))
        except RaceWait:
            out.append(None)
            waiting[name] = (index, step)
        moved = True
        while moved:
            moved = False
            for other, (at, held) in list(waiting.items()):
                if race.blocker(sessions[other].key) is not None:
                    continue
                try:
                    out[at] = {"waited": True, "freed_by": index, "then": attempt(other, held)}
                except RaceWait:
                    continue
                del waiting[other]
                moved = True
    for at, _ in waiting.values():
        out[at] = {"waited": True, "freed_by": None}
    return out
`

async function oursPostgres(cases) {
  const runtime = await getPythonRuntime()
  const payload = cases.map((c) => ({
    statements: splitStatements(c.schema || '').statements,
    setup: (c.setup || []).map((sql) => [sql, null]),
    steps: c.steps,
  }))
  const code = `${SQL_HARNESS}
CASES = json.loads(${JSON.stringify(JSON.stringify(payload))})
LAT = json.loads(${JSON.stringify(JSON.stringify(loadLatencyTable()['sql-database']))})
[run_case(c, LAT) for c in CASES]`
  return shorten(await runtime.evalTrusted(code))
}

// Why kept: both tests of the file read the same rows, and our side is run only once
const cache = new Map()

// One row per case: {case, steps: the numbers of the steps that differ, real, ours, recorded, expected}.
function compare(product) {
  if (!cache.has(product)) cache.set(product, run(product))
  return cache.get(product)
}

async function run(product) {
  const rows = []
  for (const file of caseFiles(product)) {
    const cases = JSON.parse(fs.readFileSync(file, 'utf8'))
    const recorded = JSON.parse(fs.readFileSync(recordedPath(file), 'utf8')).cases
    let ours
    if (product === 'postgres') ours = await oursPostgres(cases)
    else {
      ours = []
      for (const c of cases) ours.push(await oursRedis(c))
    }
    cases.forEach((c, i) => {
      const real = recorded[c.name] || []
      const count = c.steps.filter((s) => !s.wait).length
      const steps = Array.from({ length: count }, (_, n) => n).filter((n) => !isDeepStrictEqual(real[n], ours[i][n]))
      rows.push({ case: c.name, steps, real: steps.map((n) => real[n]), ours: steps.map((n) => ours[i][n]), recorded: real.length, expected: count })
    })
  }
  return rows
}

module.exports = { compare }
