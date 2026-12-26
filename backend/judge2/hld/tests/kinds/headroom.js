'use strict'
// Test kind `headroom` (H-G09). Why: a design that is fine at the peak but breaks one notch above it has no room for growth or a
// bad day. The load is raised until something breaks; the breaking point must be at least `min_multiplier` (2 x by default,
// 21 section 6.1 stage 4). "Equal passes": breaking at exactly 2 x is enough.
const { breakingPoint } = require('../../engine')
const { pass, fail, fillText } = require('../outcome')
const { limitWords, sharers } = require('../../checks/underBusy')
const { HELD_LIMIT } = require('../../engine/held')

// Why a tolerance: the engine rounds the multiplier to 9 decimals
const EPS = 1e-9

module.exports = {
  id: 'headroom',
  defaultStage: 'headroom',
  needsCleanShape: true,
  paramsSchema: { min_multiplier: { type: 'number', exclusiveMin: 0, default: 2 } },
  run(ctx, p) {
    const bp = breakingPoint(ctx.input, {})
    const data = { breakingMultiplier: bp.multiplier, part: bp.part, limit: bp.limit, required: p.min_multiplier }
    // null: nothing is asked of any part, so nothing can break
    if (bp.multiplier === null || bp.multiplier >= p.min_multiplier - EPS) return pass(data)
    const x = Math.round(bp.multiplier * 100) / 100
    return fail(`The first part to break is ${bp.part}`, `Something breaks at ${x} x the peak: ${bp.part} (${limitWords(bp.limit)}${bp.shared ? `; ${sharers(bp.limit)} share each node` : ''}). It must hold at least ${p.min_multiplier} x.${bp.limit === HELD_LIMIT ? ` ${fillText(bp.part, bp.waitingFor)}` : ''}`, data)
  },
}
