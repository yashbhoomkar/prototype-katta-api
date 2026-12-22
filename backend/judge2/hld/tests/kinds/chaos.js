'use strict'
// Test kind `chaos` (H-G14 a part dies, H-G15 slow database, H-G16 cache emptied). Why one kind: each is "run the peak for 60
// simulated seconds, make one thing go wrong at a set time, and ask whether errors settle within the problem's limits"; what goes
// wrong is the row's `fault` (22 section 8: a fault is its own file, the kind only chooses one and says where).
// `fault.target` says where: `busiest_<role>` is the busiest part of that role at the peak (the busiest store), a bare role name
// is every part of that role, anything else is a part id. A kill takes one unit, the primary of a store with one (the worst case,
// 21 section 13 row 39).
const { FAULTS } = require('../../faults')
const { ROLES } = require('../../load/capacity')
const { pass, fail, skip, runChecks, limitsOf, drainAfter } = require('../outcome')

const BUSIEST = /^busiest_([a-z_]+)$/

module.exports = {
  id: 'chaos',
  defaultStage: 'chaos',
  needsCleanShape: true,
  paramsSchema: {
    multiplier: { type: 'number', exclusiveMin: 0, default: 1 },
    fault: {
      type: 'object',
      required: true,
      fields: {
        type: { type: 'string', required: true, enum: ['kill', 'slow', 'flush'] },
        target: { type: 'string' },
        at_s: { type: 'number', min: 0, default: 10 },
        duration_s: { type: 'number', exclusiveMin: 0 },
        factor: { type: 'number', exclusiveMin: 1 },
      },
    },
    max_error_rate: { type: 'number', min: 0, max: 1 },
    recover_within_s: { type: 'number', min: 0 },
  },
  // Why a hook: a rule that spans two settings (a slow-down needs a factor, a kill needs a target) cannot be a per-field rule
  validate(p) {
    const problems = []
    const f = p.fault
    if (!Object.hasOwn(FAULTS, f.type)) problems.push({ where: 'params.fault.type', message: `"${f.type}" is not a fault of the judge` })
    if (f.type === 'slow' && f.factor === undefined) problems.push({ where: 'params.fault.factor', message: 'a slow-down needs a factor above 1' })
    if ((f.type === 'kill' || f.type === 'slow') && f.target === undefined) problems.push({ where: 'params.fault.target', message: `a ${f.type} needs a target (a part id, a role, or busiest_<role>)` })
    return problems
  },
  run(ctx, p) {
    const f = p.fault
    const { maxErrorRate, recoverWithinS } = limitsOf(ctx.spec, p)
    // resolve the target against this reader's drawing
    let target = {}
    // Why the engine's parts and not ctx.design.parts: the drawing also holds clients, external parts and kinds with no capacity
    // row, which the engine has no part for; naming one made the fault throw a RangeError out of the judge (a 500 on Submit)
    const known = ctx.engineParts()
    if (f.target !== undefined) {
      const m = BUSIEST.exec(f.target)
      if (m && ROLES.includes(m[1])) {
        // Why: a drawing that keeps its data only in an object store still has a "busiest store" to hurt
        const loaded = ctx.loadedParts()
        const standIn = m[1] === 'db' && !loaded.some((x) => x.role === 'db') && loaded.some((x) => x.role === 'object_store')
        const id = ctx.busiest(standIn ? 'object_store' : m[1])
        if (id === null) return skip(`The drawing has no ${m[1]} part to try this on.`)
        // Why: losing the one unit of a regional managed service is losing the service, which no design survives (21 section 13, row 47)
        if (standIn && f.type === 'kill' && ctx.isManagedOne(known.find((x) => x.id === id))) return skip('The only store is one managed service per Region, so it has no unit to lose.')
        target = { part: id }
      } else if (ROLES.includes(f.target)) {
        if (!known.some((x) => x.role === f.target)) return skip(`The drawing has no ${f.target} part to try this on.`)
        target = { role: f.target }
      } else {
        if (!known.some((x) => x.id === f.target)) return skip(`The drawing has no part "${f.target}" to try this on.`)
        target = { part: f.target }
      }
    }
    const params = { ...target }
    if (f.type === 'slow') {
      params.factor = f.factor
      if (f.duration_s !== undefined) params.forS = f.duration_s
    }
    // Why from the end of a slow-down: until then the readers are held back on purpose; a dead unit never returns
    const drain = drainAfter(ctx.spec, f.at_s + (f.type === 'slow' ? (f.duration_s ?? 0) : 0))
    const report = ctx.timeline({ multiplier: p.multiplier, faults: [{ fault: f.type, at: f.at_s, params }] }, drain.options)
    const bad = runChecks(report, [{ id: 'recovers_within', params: { max_error_rate: maxErrorRate, within_s: recoverWithinS, from_s: f.at_s } }, ...drain.checks])
    const data = { fault: f.type, target: params.part ?? params.role ?? null, atS: f.at_s }
    return bad === null ? pass(data) : fail(bad.safe, bad.text, { ...data, failed: bad.failed })
  },
}
