'use strict'
// Test kind `zone_down` (H-G13). Why: a whole zone is lost at once (power, network), taking everything in it. Each zone that holds a
// part is lost in turn at `at_s` while the peak is running, and the errors must settle within the limits of the problem. Zones that
// hold no part are not zones of the drawing, so they are never tried (22 section 6.1). A regional part (zone null) loses its share
// (the fault file says how much). One timeline per zone: a failure in one zone does not hide a failure in another.
const { pass, fail, skip, runChecks, limitsOf, drainAfter, NO_ZONES } = require('../outcome')

module.exports = {
  id: 'zone_down',
  defaultStage: 'zone_down',
  needsCleanShape: true,
  paramsSchema: {
    at_s: { type: 'number', min: 0, default: 10 },
    max_error_rate: { type: 'number', min: 0, max: 1 },
    recover_within_s: { type: 'number', min: 0 },
  },
  run(ctx, p) {
    const { maxErrorRate, recoverWithinS } = limitsOf(ctx.spec, p)
    const zones = ctx.zones()
    // Why a skip: with no zone to lose nothing was tried, and a pass would tell the reader it had been
    if (zones.length === 0) return skip(NO_ZONES)
    const bad = []
    const drain = drainAfter(ctx.spec, p.at_s)
    for (const zone of zones) {
      const report = ctx.timeline({ faults: [{ fault: 'zone_down', at: p.at_s, params: { zone } }] }, drain.options)
      const b = runChecks(report, [{ id: 'recovers_within', params: { max_error_rate: maxErrorRate, within_s: recoverWithinS, from_s: p.at_s } }, ...drain.checks])
      if (b !== null) bad.push({ zone, ...b })
    }
    const data = { zones, failed: bad.map((b) => ({ zone: b.zone, failed: b.failed })) }
    if (bad.length === 0) return pass(data)
    return fail(`Losing ${bad.map((b) => b.zone).join(', ')} breaks the design`, bad.map((b) => `Losing ${b.zone}: ${b.text}`).join(' '), data)
  },
}
