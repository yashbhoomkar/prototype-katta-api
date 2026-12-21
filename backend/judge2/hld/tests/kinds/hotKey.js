'use strict'
// Test kind `hot_key` (H-G10 and traffic-shape rows such as H-S-us-01). Why: one popular key lands on one cache node or one table
// partition, however many there are, so a design can have plenty of units in total and still melt at the one that holds the key.
// The load is the steady engine's hot key: `share` of one endpoint's requests go to one key, at `multiplier` x the peak.
// `minutes` is how long the spike lasts; the steady engine has no time, so it is documented here and not used (a long spike is
// judged as a steady load, which is the cautious reading).
const { pass, fail, runChecks, steadyView } = require('../outcome')

module.exports = {
  id: 'hot_key',
  defaultStage: 'headroom',
  needsCleanShape: true,
  paramsSchema: {
    // Why optional: a generic test names no endpoint; the biggest one by traffic is the one a popular key would hit
    endpoint: { type: 'endpoint' },
    share: { type: 'number', required: true, exclusiveMin: 0, max: 1 },
    multiplier: { type: 'number', exclusiveMin: 0, default: 1 },
    minutes: { type: 'number', exclusiveMin: 0 },
    max_busy: { type: 'number', exclusiveMin: 0, default: 1 },
    p99_within_target: { type: 'boolean', default: true },
    max_error_rate: { type: 'number', min: 0, max: 1, default: 0 },
  },
  run(ctx, p) {
    // Why the first of equals: a tie must give the same answer every time
    const biggest = ctx.spec.endpoints.reduce((best, e) => (e.trafficShare > best.trafficShare ? e : best), ctx.spec.endpoints[0])
    const endpoint = p.endpoint ?? biggest.key
    const report = ctx.steady({ multiplier: p.multiplier, hotKey: { endpoint, share: p.share } })
    const bad = runChecks(report, [
      { id: 'under_busy', params: { max_busy: p.max_busy } },
      { id: 'within_target', params: { p99: p.p99_within_target, max_error_rate: p.max_error_rate } },
    ])
    const data = { ...steadyView(report), endpoint, share: p.share }
    return bad === null ? pass(data) : fail(bad.safe, bad.text, data)
  },
}
