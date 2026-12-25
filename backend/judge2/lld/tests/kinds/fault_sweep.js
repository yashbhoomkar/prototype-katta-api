// TestKind `fault_sweep` (L-G08): each call a request makes to a store or a queue fails in turn, not only the first; as a
// refusal and as a timeout. The behaviour model then judges the answers, the retry of a safe request and the reads.
// Why every call: a handler that reports the failure of its first call can still swallow that of its second, answering
// as saved what was lost, or stop between two writes and never finish the work.
// Why the model: after a fault no author knows the one right answer; 503 means "not said what happened", and everything
// else must be what the description allows.
'use strict'

const { getCheck } = require('../../checks')
const { resolveFaults } = require('../../faults')
const { STORE_KINDS } = require('../../faults/fail_next')
const { eventOf } = require('../../checks/matches_model')
const { pythonSteps } = require('../steps')
const { isRead, scenariosOf } = require('./sequences')
const { lagOf } = require('./probes')

// Why queues too: work a queue never got is lost like a row the database never got
const KINDS = Object.freeze([...STORE_KINDS, 'queue', 'pubsub', 'event-stream'])
const MODES = Object.freeze(['down', 'timeout'])

// The first and the last place each different call is made. Why the last too: by then more is stored, so a wrong
// answer ("0 calls", "free") differs from the right one. Why by what the call is and what it was answered: the same code fails
// the same way the second time, and each run costs a new world
function pointsOf(ctx, scenarios, parts) {
  const seen = new Map()
  for (const [n, test] of scenarios.entries()) {
    const clean = ctx.runtime.runTest({ ...ctx.setup, steps: resolveFaults(test.python, ctx.setup.parts) })
    if (!clean.ok) continue
    test.steps.forEach((step, i) => {
      const trace = step.type === 'send' && clean.steps[i] && clean.steps[i].trace
      if (!trace) return
      // Why only without a kept copy or a queue in the design: with one, another answer may be the right older one
      const exact = isRead(step) && !ctx.setup.parts.some((p) => ['cache', 'cdn', 'queue', 'pubsub', 'event-stream', 'worker'].includes(p.kind))
      const read = exact && trace.response ? JSON.stringify([trace.response.status_code, trace.response.body]) : null
      const count = {}
      for (const hop of trace.hops || []) {
        if (!parts.has(hop.part)) continue
        const k = count[hop.part] || 0
        count[hop.part] = k + 1
        const key = JSON.stringify([step.endpoint, hop.part, hop.operation, k, trace.response && trace.response.status_code])
        // Why writes first in the order below: what is lost is lost by a write
        const point = { n, i, part: hop.part, k, read, write: !isRead(step), queue: !STORE_KINDS.includes(parts.get(hop.part)) }
        if (!seen.has(key)) seen.set(key, { first: point })
        else seen.get(key).last = point
      }
    })
  }
  // Why all first places before any last one: the cap then cuts repeats, never a kind of call
  const byWrite = (a, b) => Number(b.write) - Number(a.write)
  const all = [...seen.values()]
  return [...all.map((p) => p.first).sort(byWrite), ...all.flatMap((p) => (p.last ? [p.last] : [])).sort(byWrite)]
}

// How often the outside service did its work in one run, `before` being the faults put first
function workDone(ctx, test, wait, before) {
  const steps = [...before, ...test.steps, { type: 'advance', ms: wait }, { type: 'advance', ms: wait }]
  const snapshot = { actions: ctx.setup.parts.filter((p) => p.kind === 'external-service').map((p) => ({ part: p.name, action: 'snapshot' })), keep: true }
  const out = ctx.runtime.runTest({ ...ctx.setup, steps: [...resolveFaults(pythonSteps(steps), ctx.setup.parts), snapshot] })
  if (!out.ok) return null
  const calls = (out.steps[steps.length]?.results || []).flatMap((s) => s.calls)
  // Why `told`: a caller answered 5xx knows the work may not be done and sends again, so less work is then no loss
  const told = out.steps.some((s) => s && s.trace && s.trace.response && s.trace.response.status_code >= 500)
  return { done: calls.filter((c) => c.outcome === 'done' || c.outcome === 'dropped_after_work').length, told }
}

const standIn = (params) => ({ type: 'fault', fault: 'stand_in', params })

// Why: an answer lost on the way from the outside service must not make a thing done twice where the description says
// once, and a refusal of one try must not leave it undone
function twiceFailure(ctx, scenarios) {
  if (!ctx.setup.parts.some((p) => p.kind === 'external-service')) return null
  for (const test of scenarios.filter((t) => t.once)) {
    const clean = workDone(ctx, test, test.once, [])
    if (!clean || !clean.done) continue
    const lost = workDone(ctx, test, test.once, [standIn({ drop: 1 })])
    if (lost && lost.done > clean.done) return { failure: { step: null, reason: `an answer of the outside service was lost and it then did the work ${lost.done} times, not ${clean.done}` }, traces: [] }
    const refused = workDone(ctx, test, test.once, [standIn({ refuse: 1 })])
    if (refused && !refused.told && refused.done < clean.done) return { failure: { step: null, reason: `the outside service refused one call and it then did the work ${refused.done} times, not ${clean.done}` }, traces: [] }
  }
  return null
}

// Why a minute: longer than any error may sensibly be kept at an edge, and longer than a lock a failed write left
const KEPT_ERROR_MS = 60_000

// Is this answer one that says nothing about what happened? Why 502 and 504 as 503: the platform in front says as
// little. Why also 500 after a time out or a failed queue: the description asks for 503 when a database call fails; a
// client's timeout error or a queue's own error that nobody catches is a crash, not a wrong success or a lost write,
// and right designs differ in which of them they name
const unsaidStatus = (status, lenient) => status === 502 || status === 503 || status === 504 || (lenient && status === 500)

// One run with the fault at one call: { failure, unsaid }. Why `retried` apart: a retry finishes what a lost write left
// undone, so it would hide an answer that wrongly reported success; that run sends the request once
function runPoint(ctx, test, { i, part, k, queue, read }, mode, retried, wait) {
  const step = test.steps[i]
  const lenient = queue || mode === 'timeout'
  const fault = (params) => ({ type: 'fault', fault: 'fail_next', params })
  // Why after a wait: a lock or a lease the failed one left has then ended
  const steps = [...test.steps.slice(0, i), fault({ part, skip: k, mode }), step, fault({ on: false, part }), ...(retried ? [{ type: 'advance', ms: wait }, step] : []), ...test.steps.slice(i + 1)]
  const out = ctx.runtime.runTest({ ...ctx.setup, steps: resolveFaults(pythonSteps(steps), ctx.setup.parts) })
  if (!out.ok) return {}
  const events = []
  let faulted = null
  let unsaid = null
  let waited = 0
  for (const [at, s] of steps.entries()) {
    const result = out.steps[at]
    if (faulted && s.type === 'advance') waited += s.ms
    if (s.type !== 'send' || !result || !result.trace) continue
    const status = result.trace.response && result.trace.response.status_code
    if (at === i + 1) {
      faulted = result.trace
      if (unsaidStatus(status, lenient)) {
        unsaid = { request: result.request, trace: result.trace, at: events.length }
        // Why the run ends without a retry: nobody knows whether the request happened
        if (!retried) break
        continue
      }
      // Why: "right or 503" holds for the requests after the fault too, but a read a minute later with a healthy store
      // that still says 503 is an error somebody kept
    } else if (faulted && status === 503 && (!isRead(s) || waited < KEPT_ERROR_MS)) continue
    events.push(eventOf(result.request, result.trace))
  }
  // Why against the run without the fault too: a model may allow an old answer (a minute-old count), but what a read
  // makes up when its only store is away ("0 calls", "not found") is not that
  if (read && faulted && !unsaidStatus(faulted.response && faulted.response.status_code, lenient)
    && (!faulted.response || JSON.stringify([faulted.response.status_code, faulted.response.body]) !== read)) {
    // Why a missing answer has its own words: a handler that returned nothing has no status to show
    const said = faulted.response ? `answered ${faulted.response.status_code} ${JSON.stringify(faulted.response.body)}` : 'gave no answer'
    return { found: true, failure: { step: null, reason: `after a ${mode === 'down' ? 'failed' : 'timed out'} call to ${part}: the read ${said}, not what it answers otherwise, and not 503`, ...(faulted.error ? { error: faulted.error, trace: faulted } : {}) }, traces: [faulted] }
  }
  let verdict
  try {
    const judge = (history) => getCheck('matches_model').check({ events: history }, {}, ctx)
    verdict = judge(events)
    const again = unsaid && events[unsaid.at]
    // Why the second history: the failed request may have done its work, and the retry then tells its answer
    if (!verdict.pass && again) {
      const happened = { ...eventOf(unsaid.request, unsaid.trace), status: again.status, response: again.response }
      if (judge([...events.slice(0, unsaid.at), happened, ...events.slice(unsaid.at)]).pass) verdict = { pass: true }
    }
  } catch {
    // Why passed: a model that breaks on an answer it never saw says nothing about the design
    return {}
  }
  if (verdict.pass) return { unsaid: !!unsaid }
  const crashed = out.steps.map((r) => r && r.trace).find((t) => t && t.error)
  return { found: true, failure: { step: null, reason: `after a ${mode === 'down' ? 'failed' : 'timed out'} call to ${part}: ${verdict.reason}`, ...(crashed ? { error: crashed.error, trace: crashed } : {}) }, traces: [faulted].filter(Boolean) }
}

module.exports = {
  id: 'fault_sweep',
  paramsSchema: { type: 'object' },
  generate({ problem, written, hasModel, settings }) {
    if (!hasModel) return [{ visibility: 'hidden', runs: [], skip: 'checked on Submit' }]
    const safe = problem.endpoints.filter((e) => e.safe_to_retry).map((e) => `${e.method} ${e.path}`)
    const wait = { type: 'advance', ms: Math.max(lagOf(problem), KEPT_ERROR_MS + 1000) }
    const runs = scenariosOf(written).map((s) => {
      // Why read back at the end: a write answered as saved must still be there, also when the test itself never looks
      const reads = [...new Map(s.filter((x) => x.type === 'send' && isRead(x)).map((x) => [JSON.stringify([x.path, x.query]), x])).values()]
      const steps = [...s, wait, ...reads]
      // Why from the rules' own word ("at once" is another word): only then is a second time wrong
      const once = /(?<!at )\bonce\b/i.test((problem.rules || []).join(' ')) ? Math.max(lagOf(problem), 200_000) : 0
      return { id: 'L-G08', steps, once, wait: wait.ms, python: pythonSteps(steps), safe, max: settings.max_runs, endpoints: [...new Set(steps.map((x) => x.endpoint).filter(Boolean))] }
    })
    return [{ visibility: 'hidden', runs, none: 'the description has no writing endpoint' }]
  },
  run(ctx, test) {
    const parts = new Map(ctx.setup.parts.filter((p) => KINDS.includes(p.kind)).map((p) => [p.name, p.kind]))
    if (!parts.size) return { skip: 'your design has no store' }
    const twice = twiceFailure(ctx, test.runs)
    if (twice) return twice
    const points = pointsOf(ctx, test.runs, parts)
    let left = test.runs[0].max
    for (const point of points) {
      for (const mode of MODES) {
        if (left-- <= 0) return { failure: null, traces: [] }
        const test0 = test.runs[point.n]
        let out = runPoint(ctx, test0, point, mode, false, test.runs[0].wait)
        // Why only after an answer that said nothing: then the description's safe request is sent again and must work
        if (!out.found && !out.unsaid && point.queue && test0.once && ctx.setup.parts.some((p) => p.kind === 'external-service')) {
          left--
          const clean = workDone(ctx, test0, test0.once, [])
          const lossy = [...test0.steps.slice(0, point.i), { type: 'fault', fault: 'fail_next', params: { part: point.part, skip: point.k, mode } }, test0.steps[point.i], { type: 'fault', fault: 'fail_next', params: { on: false, part: point.part } }, ...test0.steps.slice(point.i + 1)]
          const done = clean && workDone(ctx, { steps: lossy }, test0.once, [])
          if (clean && done && !done.told && done.done < clean.done) return { failure: { step: null, reason: `a call to ${point.part} failed, the request was still answered, and the outside service then did the work ${done.done} times, not ${clean.done}` }, traces: [] }
        }
        if (!out.found && out.unsaid && test.runs[0].safe.includes(test0.steps[point.i].endpoint)) {
          left--
          out = runPoint(ctx, test0, point, mode, true, test.runs[0].wait)
        }
        if (out.found) return { failure: out.failure, traces: out.traces }
      }
    }
    return { failure: null, traces: [] }
  },
}
