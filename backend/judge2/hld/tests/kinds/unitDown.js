'use strict'
// Test kind `unit_down` (H-G12). Why: "any one machine can fail" is the smallest failure there is. Each part that carries work loses
// one unit (one copy, replica or node), or the whole part if it has only one, and the design must still hold the peak: no part
// over 100 % busy and every endpoint within its target. Every weak part is named in the one result, so the reader fixes them all
// in one round (21 section 6.1 stage 5). Steady, not timeline: this is "after the health check", the long-run state; the dying
// itself is H-G14.
const { pass, fail, runChecks } = require('../outcome')

module.exports = {
  id: 'unit_down',
  defaultStage: 'one_down',
  needsCleanShape: true,
  paramsSchema: {
    checks: { type: 'list', of: ['under_busy', 'within_target'], default: ['under_busy', 'within_target'] },
    max_busy: { type: 'number', exclusiveMin: 0, default: 1 },
    p99_within_target: { type: 'boolean', default: true },
    max_error_rate: { type: 'number', min: 0, max: 1, default: 0 },
  },
  run(ctx, p) {
    const known = { under_busy: { max_busy: p.max_busy }, within_target: { p99: p.p99_within_target, max_error_rate: p.max_error_rate } }
    const weak = []
    const skipped = []
    const tested = []
    for (const part of ctx.loadedParts()) {
      // Why skipped, and named: a regional one-unit managed service (queue, topic, gateway...) is one service per Region, so its
      // "one unit" is all of it and no design could pass; the provider keeps it available. The note tells the reader it was not tried.
      if (ctx.isManagedOne(part)) {
        skipped.push({ part: part.id, note: `${part.id} is one managed service per Region, spread over every zone by the provider, so it has no unit to lose; not tried.` })
        continue
      }
      tested.push(part.id)
      // Why 1 even for a one-unit part: removing its only unit takes the whole part away, which is exactly "or the whole part if it has one"
      const report = ctx.steady({ multiplier: 1, removed: { [part.id]: 1 } })
      const bad = runChecks(report, p.checks.map((id) => ({ id, params: known[id] })))
      if (bad === null) continue
      const wholePart = part.units === 1
      // `line` is this part's own sentence, so a screen can list the weak parts one per line
      weak.push({ part: part.id, wholePart, safe: bad.safe, text: bad.text, line: `Losing ${wholePart ? 'all of' : 'one unit of'} ${part.id}: ${bad.text}` })
    }
    const data = { tested, skipped, weak }
    if (weak.length === 0) return pass(data)
    return fail(
      `Weak parts: ${weak.map((w) => w.part).join(', ')}`,
      weak.map((w) => w.line).join(' '),
      data,
    )
  },
}
