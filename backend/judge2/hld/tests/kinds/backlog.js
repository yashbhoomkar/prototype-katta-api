'use strict'
// Test kind `backlog` (H-G17). Why: a queue is allowed to fill during a burst (that is what it is for), but it must empty again within
// the problem's limit once the burst is over; a design whose workers cannot keep up never recovers. Only problems that have a queue
// have such a limit (`queue_drain_within_s` in problem.yaml), so a problem with none skips this test by itself.
const { pass, fail, skip, runChecks } = require('../outcome')

module.exports = {
  id: 'backlog',
  defaultStage: 'load',
  needsCleanShape: true,
  paramsSchema: {
    multiplier: { type: 'number', exclusiveMin: 0, default: 3 },
    start_s: { type: 'number', min: 0, default: 10 },
    duration_s: { type: 'number', exclusiveMin: 0, max: 300, default: 10 },
    queue_drain_within_s: { type: 'number', min: 0 },
  },
  run(ctx, p) {
    const within = p.queue_drain_within_s ?? ctx.spec.targets.queueDrainWithinS
    if (within === null || within === undefined) return skip('This problem has no queue to drain.')
    const endsAt = p.start_s + p.duration_s
    const durationS = Math.max(60, Math.ceil(endsAt + within + 10))
    const report = ctx.timeline({ burst: { at: p.start_s, forS: p.duration_s, multiplier: p.multiplier } }, { durationS })
    const bad = runChecks(report, [{ id: 'drains_within', params: { within_s: within, from_s: endsAt } }])
    const data = { multiplier: p.multiplier, startS: p.start_s, forS: p.duration_s, withinS: within }
    return bad === null ? pass(data) : fail(bad.safe, bad.text, { ...data, failed: bad.failed })
  },
}
