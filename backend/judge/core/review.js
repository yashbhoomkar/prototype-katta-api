'use strict'
// Why this file exists: JUDGE.md 5.6 lists the hints every result shows and says they never change the verdict. Most of them are facts about what the
// visible tests made the code do (a scan, a call nobody waits for, a cache nobody reads), so they are read from the visible scenarios' traces only:
// a hint taken from hidden inputs could carry them out (JUDGE.md 5.4, 5.5). Pure functions of the results, shared by the browser and the server.
const { classKey, partOf } = require('./profiles')

// how many times busier one client's functions must be than another's for a service serving both to be called a split candidate (JUDGE.md 5.6)
const SPLIT_RATIO = 5

// "a find on a field with no index (with the table, file and line)": one hint per place in the code, however many times the tests ran it
const scanHints = (results) => {
  const hints = []
  const seen = new Set()
  for (const res of results) {
    for (const ev of (res && res.trace) || []) {
      if (ev.op !== 'db_read' || ev.access !== 'scan' || !Array.isArray(ev.at)) continue
      const table = ev.target.slice(ev.target.indexOf('.') + 1)
      const key = `${ev.at[0]}\u0000${ev.at[1]}\u0000${ev.target}`
      if (seen.has(key)) continue
      seen.add(key)
      const fields = Array.isArray(ev.fields) ? ev.fields : []
      const what = fields.length ? `find on ${table} by ${fields.join(', ')}` : `find on ${table} with no condition`
      hints.push({
        code: 'full_scan',
        file: ev.at[0],
        line: ev.at[1],
        part: ev.part,
        message: `${ev.at[0]} line ${ev.at[1]}: ${what} reads the whole table (no index covers it), which costs as much as 100 indexed reads. Add index() to the field in the schema, or look the row up by its key.`
      })
    }
  }
  return hints
}

// "a live call that the tests show could be a publish (nothing waits for its result)": every traced call from one part to one function returned nothing,
// and the call was made at least once. One hint per (caller, callee).
const publishHints = (results, fileOf) => {
  const seen = new Map()
  for (const res of results) {
    for (const ev of (res && res.trace) || []) {
      if (ev.op !== 'call' || partOf(ev.target) === ev.part || ev.ret === undefined) continue
      const key = `${ev.part}\u0000${ev.target}`
      const s = seen.get(key) || { part: ev.part, target: ev.target, nothing: true }
      if (ev.ret !== 'none') s.nothing = false
      seen.set(key, s)
    }
  }
  const hints = []
  for (const s of seen.values()) {
    if (!s.nothing) continue
    hints.push({
      code: 'call_could_publish',
      part: s.part,
      message: `${fileOf(s.part)} calls ${s.target} and, in every test, nothing came back from it. If nothing waits for the result, publish an event instead: a slow ${s.target} would then never slow ${fileOf(s.part)} down.`
    })
  }
  return hints
}

// "a cache that is written but never read, or read but never written": from the facts of the visible traces; a cache the tests never touched says nothing
const cacheHints = (facts) => {
  const hints = []
  for (const [name, f] of facts) {
    if (f.sets > 0 && f.gets === 0) hints.push({ code: 'cache_never_read', part: name, message: `${name} is written in the tests but never read, so it only costs writes` })
    else if (f.gets > 0 && f.sets === 0) hints.push({ code: 'cache_never_written', part: name, message: `${name} is read in the tests but never written (set), so every read is a miss` })
  }
  return hints
}

// "a service file serving functions for two different clients with very different traffic (split candidates)": by the problem's traffic shares, per client of the file
const splitHints = (judge, raws, fileOf) => {
  const byPart = new Map()
  for (const f of judge.functions || []) {
    const raw = raws.get(f.name)
    if (!raw) continue
    let m = byPart.get(raw.part)
    if (!m) byPart.set(raw.part, (m = new Map()))
    const c = m.get(f.client) || { share: 0, fns: [] }
    c.share += f.share
    c.fns.push(f.name)
    m.set(f.client, c)
  }
  const hints = []
  for (const [part, clients] of byPart) {
    if (clients.size < 2) continue
    const list = [...clients.entries()].sort((a, b) => b[1].share - a[1].share)
    const [bigName, big] = list[0]
    const [smallName, small] = list[list.length - 1]
    if (!(big.share >= SPLIT_RATIO * small.share)) continue
    const pct = (v) => `${Math.round(v * 1000) / 10} %`
    hints.push({
      code: 'split_candidate',
      part,
      message: `${fileOf(part)} serves ${big.fns.join(', ')} for the ${bigName} (${pct(big.share)} of the traffic) and ${small.fns.join(', ')} for the ${smallName} (${pct(small.share)} of the traffic). Their load is very different, so they could be two services that scale on their own.`
    })
  }
  return hints
}

// "a handler or a schedule that no scenario triggered": it has no profile, so its load is not counted (JUDGE.md 5.4)
const neverRanHints = (declared, raws, mode, fileOf) => {
  const hints = []
  const seen = new Set()
  const note = (kind, service, fn, file) => {
    const key = classKey(kind, service, fn)
    const raw = raws.get(key)
    if (seen.has(key) || (raw && raw.runs > 0)) return
    seen.add(key)
    // Why Submit words it differently: its profile also holds the hidden scenarios, which this hint must not speak for (it is read from the visible ones)
    const tail = mode === 'run' ? 'never ran in the tests, so its load is not counted' : 'never ran in the visible tests (if no hidden test runs it either, its load is not counted)'
    hints.push({ code: kind === 'handler' ? 'handler_never_ran' : 'schedule_never_ran', part: service, file, message: `${fn} ${tail}` })
  }
  for (const h of (declared && declared.handlers) || []) note('handler', h.service, h.fn, fileOf(h.service))
  for (const s of (declared && declared.schedules) || []) note('schedule', s.service, s.fn, fileOf(s.service))
  return hints
}

// All the hints of JUDGE.md 5.6 that come from the visible scenarios' traces.
//   results: the visible scenarios' results; facts: profiles.collect(...).caches of them; raws: the visible profiles (Map key -> raw);
//   declared: what the files declared (World.declared); mode: 'run' | 'submit'
//   fileOf: part name -> the file to show in a message (a part may be a folder, JUDGE.md 3.4); left out, it is `<name>.py` as before
const reviewHints = ({ results, facts, raws, declared, judge, mode, fileOf = (name) => `${name}.py` }) => [
  ...scanHints(results),
  ...publishHints(results, fileOf),
  ...cacheHints(facts),
  ...splitHints(judge, raws, fileOf),
  ...neverRanHints(declared, raws, mode, fileOf)
]

module.exports = { reviewHints }
