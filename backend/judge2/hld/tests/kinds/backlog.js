'use strict'
// Test kind `backlog` (H-G17). Why: work is allowed to wait during a burst, but it must all be done within the problem's limit
// once the burst is over, and none of it may be turned away: a refused request never drains, so a drawing that has no queue and is
// overloaded must not pass for having nothing waiting. Only problems that leave work waiting
// have such a limit (`queue_drain_within_s` in problem.yaml), so a problem with none skips this test by itself.
const { pass, fail, skip, runChecks, limitsOf } = require('../outcome')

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
    if (within === null || within === undefined) return skip('Not checked: this problem sets no time in which a queue must be empty again.')
    const endsAt = p.start_s + p.duration_s
    const durationS = Math.max(60, Math.ceil(endsAt + within + 10))
    const report = ctx.timeline({ burst: { at: p.start_s, forS: p.duration_s, multiplier: p.multiplier } }, { durationS })
    // Why from the start of the burst with no time to settle, as the burst kind: errors during the burst are work lost for good
    const bad = runChecks(report, [
      { id: 'recovers_within', params: { max_error_rate: limitsOf(ctx.spec, p).maxErrorRate, within_s: 0, from_s: p.start_s } },
      { id: 'drains_within', params: { within_s: within, from_s: endsAt } },
    ])
    const data = { multiplier: p.multiplier, startS: p.start_s, forS: p.duration_s, withinS: within }
    return bad === null ? pass(data) : fail(bad.safe, bad.text, { ...data, failed: bad.failed })
  },
}
