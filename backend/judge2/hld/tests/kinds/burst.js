'use strict'
// Test kind `burst` (traffic-shape rows: "sales open at 12:00: 50 x the holds for 60 s"). Why the timeline engine: a burst is load
// that comes and goes, and what matters is what the design does while it lasts and after. `endpoint` narrows the burst to one
// endpoint (left out, every endpoint is raised). The design passes when errors stay under the limit; `recover_within_s` (0 by
// default) lets a row allow errors to settle after the burst starts, and `queue_drain_within_s` adds "every queue empties after it".
const { pass, fail, runChecks, limitsOf } = require('../outcome')

// Why capped: a step is 100 ms, so a 5-minute burst is already 3,000 steps; a longer one is a different kind of test
const MAX_BURST_S = 300

module.exports = {
  id: 'burst',
  defaultStage: 'headroom',
  needsCleanShape: true,
  paramsSchema: {
    endpoint: { type: 'endpoint' },
    multiplier: { type: 'number', required: true, exclusiveMin: 0 },
    start_s: { type: 'number', min: 0, default: 10 },
    duration_s: { type: 'number', exclusiveMin: 0, max: MAX_BURST_S, default: 30 },
    minutes: { type: 'number', exclusiveMin: 0, max: MAX_BURST_S / 60 },
    max_error_rate: { type: 'number', min: 0, max: 1 },
    recover_within_s: { type: 'number', min: 0, default: 0 },
    queue_drain_within_s: { type: 'number', min: 0 },
  },
  run(ctx, p) {
    const forS = p.minutes === undefined ? p.duration_s : p.minutes * 60
    const { maxErrorRate } = limitsOf(ctx.spec, p)
    const endsAt = p.start_s + forS
    // Why this length: the run must last past the burst by the time errors and queues are given to settle, and at least the usual 60 s
    const durationS = Math.max(60, Math.ceil(endsAt + Math.max(p.recover_within_s, p.queue_drain_within_s ?? 0) + 10))
    // Why lastsS: this load ends after forS, so a part may use its burst value if that is short enough
    const report = ctx.timeline({ lastsS: forS, burst: { at: p.start_s, forS, multiplier: p.multiplier, endpoint: p.endpoint ?? null } }, { durationS })
    const list = [{ id: 'recovers_within', params: { max_error_rate: maxErrorRate, within_s: p.recover_within_s, from_s: p.start_s } }]
    if (p.queue_drain_within_s !== undefined) list.push({ id: 'drains_within', params: { within_s: p.queue_drain_within_s, from_s: endsAt } })
    const bad = runChecks(report, list)
    const data = { endpoint: p.endpoint ?? null, multiplier: p.multiplier, startS: p.start_s, forS }
    return bad === null ? pass(data) : fail(bad.safe, bad.text, { ...data, failed: bad.failed })
  },
}
