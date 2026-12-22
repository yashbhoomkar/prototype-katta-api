// matches_model: every response is one the behaviour model (model.py, 23-LLD-JUDGE-PLAN.md section 7.2) allows after
// the requests before it; for requests sent at once, in some one-at-a-time order of them (L-G10, L-G11).
// Why the model runs in Python: model.py is ours and server-only; the host passes its text to the runtime.
// Without a model (Run in the browser never has it) a race is compared with the design's own one-at-a-time orders.
'use strict'

const { canonical } = require('./values')

// Why status and error code only, without the model: values the design picks may differ between two orders
const outline = (traces) => canonical(traces.map((t) => [t && t.response && t.response.status_code, t && t.response && t.response.body && t.response.body.error]))

// One request and its answer as the behaviour model reads them (katta/model_judge.py).
// Why here: this check defines the shape; tests/steps.js builds a run's events with it
function eventOf(request, trace) {
  const r = trace.response || {}
  return { method: request.method, path: request.path, query: request.query ?? null, body: request.body ?? null, sent_ms: trace.start_ms, done_ms: trace.end_ms, status: r.status_code ?? null, response: r.body ?? null }
}

// Why one place to build the call: sequences and races ask the same runtime entry
const ask = (ctx, history, groups) => ctx.runtime.judgeModel({ model: ctx.model, history, groups })

module.exports = {
  eventOf,
  id: 'matches_model',
  paramsSchema: { type: 'object', additionalProperties: false, properties: {} },
  // One run without races: every request in order.
  check(responses, params, ctx) {
    if (!ctx || !ctx.model) return { pass: true }
    const out = ask(ctx, responses.events, [])
    return out.history ? { pass: false, reason: out.history } : { pass: true }
  },
  // Every schedule of one race: { failure, schedule } for the first whose answers no order allows, or null.
  // Why all schedules in one call: the model's state after the set-up is the same for each, so it is built once.
  // Why diverged ones too: the model decides them (23 section 5); one with a missing answer cannot be judged.
  judgeSchedules(ctx, test, history, schedules) {
    const answered = schedules.filter((s) => s.traces.every((t) => t && t.response))
    const byModel = !!ctx.model
    // Why only for matches_model without the model: a written race keeps its own expectations and check
    if (!byModel && !(test.check && test.check.name === 'matches_model')) return null
    const fail = (schedule, reason) => {
      const crashed = schedule.traces.find((t) => t && t.error)
      return { schedule, failure: { check: 'matches_model', reason, ...(crashed ? { error: crashed.error } : {}) } }
    }
    if (!byModel) {
      // Why the first two: the replay runs both one-at-a-time orders first (katta/race.py)
      const serial = new Set(schedules.slice(0, 2).map((s) => outline(s.traces)))
      const bad = answered.find((s) => !s.diverged && !serial.has(outline(s.traces)))
      return bad ? fail(bad, 'the answers are not those of either order, one request after the other') : null
    }
    // Why: a written race is judged by its expectations; the model is asked only for what they cannot decide
    const wanted = test.check && test.check.name === 'matches_model' ? answered : answered.filter((s) => s.diverged)
    if (!wanted.length) return null
    const groups = wanted.map((s) => ({
      race: s.traces.map((t, k) => eventOf(s.requests[k], t)),
      after: (s.after || []).filter((r) => r.trace).map((r) => eventOf(r.request, r.trace)),
    }))
    const out = ask(ctx, history, groups)
    if (out.history) return fail(wanted[0], out.history)
    const at = out.groups.findIndex((g) => g !== null)
    return at === -1 ? null : fail(wanted[at], `no order of the requests sent at once allows these answers: ${out.groups[at]}`)
  },
}
