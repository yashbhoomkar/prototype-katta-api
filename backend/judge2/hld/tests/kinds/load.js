'use strict'
// Test kind `load` (H-G06 peak, H-G07 speed targets, H-G08 rush hour). Why one kind for three tests: all three are "run the steady
// engine at some multiple of the peak and ask the same checks"; they differ only in the multiple and in which checks they ask, and
// those are parameters (22 section 6.1), so they are rows of generic.yaml and not three files.
const { pass, fail, runChecks, steadyView } = require('../outcome')

module.exports = {
  id: 'load',
  // Why: a row of this kind with no `on_fail` is a scale test
  defaultStage: 'load',
  // Why: it needs the engine, so it cannot run on a drawing whose paths do not exist
  needsCleanShape: true,
  paramsSchema: {
    multiplier: { type: 'number', exclusiveMin: 0, default: 1 },
    checks: { type: 'list', of: ['under_busy', 'within_target'], default: ['under_busy', 'within_target'] },
    max_busy: { type: 'number', exclusiveMin: 0, default: 1 },
    p99_within_target: { type: 'boolean', default: true },
    max_error_rate: { type: 'number', min: 0, max: 1, default: 0 },
  },
  run(ctx, p) {
    const report = ctx.steady({ multiplier: p.multiplier })
    const known = { under_busy: { max_busy: p.max_busy }, within_target: { p99: p.p99_within_target, max_error_rate: p.max_error_rate } }
    const bad = runChecks(report, p.checks.map((id) => ({ id, params: known[id] })))
    const data = steadyView(report)
    return bad === null ? pass(data) : fail(bad.safe, bad.text, data)
  },
}
