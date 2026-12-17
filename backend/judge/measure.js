'use strict'
// Why this file exists: JUDGE.md 5.3 says the two line budgets are "set in step 1 by measuring the trace hook on the
// VPS: the whole submission budget must run in at most a third of the wall-clock backstop". This script is that
// measurement, kept so it can be repeated on the VPS (node judge/measure.js) when the machine or Pyodide changes.
const { WorkerPool } = require('./runner/pool')
const { runJob } = require('./runner/job')
const C = require('./core/constants')

// each workload is a function that executes `lines` reader lines of one kind; the kinds are chosen to bracket real designs
const WORKLOADS = {
  // a line that only increments: the cheapest line there is, so the cost of counting itself
  'plain arithmetic lines': 'def run(n):\n    t = 0\n    for i in range(n // 2):\n        t += i\n    return t',
  // a line that builds and discards a container
  'dict and list building lines': 'def run(n):\n    out = []\n    for i in range(n // 2):\n        out.append({"id": i, "tags": [i, i + 1]})\n        if len(out) > 100:\n            out = []\n    return len(out)',
  // a line that calls another reader function: frame creation per line
  'function call lines': 'def inc(x):\n    return x + 1\ndef run(n):\n    t = 0\n    for i in range(n // 3):\n        t = inc(t)\n    return t',
  // a line that sorts and formats: dearer built-ins
  'sort and format lines': 'def run(n):\n    t = 0\n    for i in range(n // 3):\n        xs = sorted([(i * 7) % 13, 5, 3, 9, 1, 8, 2, 7])\n        t += len(f"{xs} {i}")\n    return t',
  // the dearest kind: every line is an SDK call through the supervisor (capped by MAX_SDK_CALLS per scenario)
  'SDK call lines (cache get, through the supervisor)': 'from katta import cache\ndef run(n):\n    c = cache("c")\n    for i in range(min(n, 9000)):\n        c.get(i)\n    return 1'
}

const measure = async () => {
  const pool = new WorkerPool()
  await pool.warm()
  const rows = []
  for (const [name, src] of Object.entries(WORKLOADS)) {
    const files = { 'svc.py': src, 'c.py': 'from katta import Cache\ncache = Cache(ttl_seconds=60, max_items=1000)' }
    const parts = [{ name: 'svc', kind: 'service' }, { name: 'c', kind: 'cache' }]
    const perScenario = C.LINES_PER_SCENARIO - 1000
    // ten scenarios of (nearly) the per-scenario budget: 2,000,000 lines, the whole submission budget
    const scenarios = Array.from({ length: 10 }, (_, i) => ({ id: `s${i}`, steps: [{ call: 'run', args: [perScenario] }] }))
    const t = Date.now()
    const r = await runJob(pool, { files, parts, scenarios, options: { linesPerSubmission: 1e9 } }, { backstopMs: 120000 })
    const ms = Date.now() - t
    rows.push({ name, lines: r.lines, ms, microsecondsPerLine: Math.round((ms * 1000) / r.lines) })
  }
  pool.close()
  return rows
}

if (require.main === module) {
  measure().then((rows) => {
    for (const r of rows) console.log(`${r.name}: ${r.lines} lines in ${r.ms} ms = ${r.microsecondsPerLine} us/line (${(r.ms / 1000).toFixed(1)} s for the whole submission budget; a third of the backstop is ${C.BACKSTOP_MS / 3000} s)`)
  })
}

module.exports = { measure }
