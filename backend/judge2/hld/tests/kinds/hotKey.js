'use strict'
// Test kind `hot_key` (H-G10 and traffic-shape rows such as H-S-us-01). Why: one popular key lands on one cache node or one table
// partition, however many there are, so a design can have plenty of units in total and still melt at the one that holds the key.
// The load is the steady engine's hot key: `share` of one endpoint's requests go to one key, at `multiplier` x the peak.
// `minutes` is how long the spike lasts; the steady engine has no time, but a part with a burst value may use it for a spike
// short enough (load/capacity.js). Without `minutes` the spike is judged as a steady load, the cautious reading.
const { pass, fail, runChecks, steadyView } = require('../outcome')
const { rowValue } = require('../../costs')
const { costRowsFor } = require('../../load/problemSpec')
const { capacityOf } = require('../../load/capacity')

// Why a ceiling on one key: every write of one key goes to the one partition (or the one primary) that holds it, however the
// design is drawn, so a share that asks more of it than it takes would fail every design and test nothing. Why half: that
// partition holds other keys too, and their writes need the rest.
const ONE_KEY_OF_A_PARTITION = 0.5

// Why writes only: reads of a popular key can be answered by copies (a cache, a CDN, replicas), writes cannot. Why the partition
// of a key-value table: capacity.yaml's figure for it is the same 1,000 a second as a SQL primary's, so no store does better.
// Returns the share to send and, when it was lowered, the most writes a second one key is sent.
function shareFor(ctx, endpoint, asked, multiplier) {
  const rows = costRowsFor(ctx.spec, endpoint).filter((r) => r.role === 'db' && r.op === 'write')
  // Why "no cache present": a row behind a hit ratio is counted in full, the cautious side
  const writes = rows.reduce((sum, r) => sum + rowValue(r.count, ctx.spec, () => false), 0)
  const rate = ctx.spec.endpoints.find((e) => e.key === endpoint).peakRps * multiplier * writes
  const most = ONE_KEY_OF_A_PARTITION * capacityOf(ctx.capacity, 'key_value_store', 'writes_per_second', {}).perUnit
  return rate * asked <= most ? { share: asked, most: null } : { share: most / rate, most }
}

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
    const { share, most } = shareFor(ctx, endpoint, p.share, p.multiplier)
    // Why only when stated: a spike with no length may not use any burst value
    const report = ctx.steady({ multiplier: p.multiplier, hotKey: { endpoint, share }, ...(p.minutes !== undefined && { lastsS: p.minutes * 60 }) })
    const bad = runChecks(report, [
      { id: 'under_busy', params: { max_busy: p.max_busy } },
      { id: 'within_target', params: { p99: p.p99_within_target, max_error_rate: p.max_error_rate } },
    ])
    const data = { ...steadyView(report), endpoint, share }
    if (bad === null) return pass(data)
    // Why said to the reader: otherwise the share they are judged at is not the one the test names
    const why = most === null ? '' : ` One key is sent ${Math.round(share * 1000) / 10} % of the requests here, so that it writes at most ${most} a second: half of what one partition takes, since other keys share it.`
    return fail(`${bad.safe}${why}`, `${bad.text}${why}`, data)
  },
}
