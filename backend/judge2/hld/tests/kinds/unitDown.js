'use strict'
// Test kind `unit_down` (H-G12). Why: "any one machine can fail" is the smallest failure there is. Each part that carries work loses
// one unit (one copy, replica or node), or the whole part if it has only one, and the design must still hold the peak: no part
// over 100 % busy and every endpoint within its target. Every weak part is named in the one result, so the reader fixes them all
// in one round (21 section 6.1 stage 5). Steady, not timeline: this is "after the health check", the long-run state; the dying
// itself is H-G14. A part that is over its limit with nothing lost is named once, as that, and not again under every other part's loss.
const { pass, fail, runChecks } = require('../outcome')

// Why a margin: a loss elsewhere can move a figure by a rounding step or a little latency, which is not that loss's doing
const WORSE = 1.1

// A report with what already failed before any loss taken out, unless the loss makes it clearly worse, so each removal is blamed only for
// what it causes: losing 1 of 48 overloaded servers adds nothing new, losing 1 of 2 does
function newSince(report, before) {
  const busy = new Map(before.parts.map((p) => [p.id, p]))
  const ends = new Map(before.endpoints.map((e) => [e.key, e]))
  return {
    ...report,
    parts: report.parts.filter((p) => {
      const was = busy.get(p.id)
      return !was || p.busy > was.busy * WORSE
    }),
    endpoints: report.endpoints.filter((e) => {
      const was = ends.get(e.key)
      return !was || (was.served && !e.served) || e.errorRate > was.errorRate * WORSE || e.p99Ms > was.p99Ms * WORSE
    }),
  }
}

// The parts and endpoints of the whole design's report that fail the checks: what newSince compares with
function failing(report, failed) {
  const parts = new Set(failed.flatMap((f) => (f.parts || []).map((p) => p.part)))
  const ends = new Set(failed.flatMap((f) => (f.endpoints || []).map((e) => e.endpoint)))
  return { parts: report.parts.filter((p) => parts.has(p.id)), endpoints: report.endpoints.filter((e) => ends.has(e.key)) }
}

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
    const checks = p.checks.map((id) => ({ id, params: known[id] }))
    const weak = []
    const skipped = []
    const tested = []
    // Why first and once: what fails with every unit in place is not the weakness of the part that is then taken away
    const whole = ctx.steady({ multiplier: 1 })
    const already = runChecks(whole, checks)
    const before = already && failing(whole, already.failed)
    if (already) weak.push({ part: before.parts.map((x) => x.id).join(', ') || null, baseline: true, wholePart: false, safe: already.safe, text: already.text, line: `Already without any loss: ${already.text}` })
    for (const part of ctx.loadedParts()) {
      // Why skipped, and named: a regional one-unit managed service (queue, topic, gateway...) is one service per Region, so its
      // "one unit" is all of it and no design could pass; the provider keeps it available. The note tells the reader it was not tried.
      if (ctx.isManagedOne(part)) {
        skipped.push({ part: part.id, note: `${part.id} is one managed service per Region, spread over every zone by the provider, so it has no unit to lose; not tried.` })
        continue
      }
      // Why skipped: this is the long-run state, and by then the service's own standby has brought the lost unit back (the dying
      // itself is the chaos and zone tests)
      if (part.standby) {
        skipped.push({ part: part.id, note: `${part.id} keeps a standby copy by itself, so a lost unit comes back with its data; not tried.` })
        continue
      }
      tested.push(part.id)
      // Why 1 even for a one-unit part: removing its only unit takes the whole part away, which is exactly "or the whole part if it has one"
      const report = ctx.steady({ multiplier: 1, removed: { [part.id]: 1 } })
      const bad = runChecks(before ? newSince(report, before) : report, checks)
      if (bad === null) continue
      const wholePart = part.units === 1
      // `line` is this part's own sentence, so a screen can list the weak parts one per line
      weak.push({ part: part.id, wholePart, safe: bad.safe, text: bad.text, line: `Losing ${wholePart ? 'all of' : 'one unit of'} ${part.id}: ${bad.text}` })
    }
    const data = { tested, skipped, weak }
    if (weak.length === 0) return pass(data)
    const lost = weak.filter((w) => !w.baseline).map((w) => w.part)
    return fail(
      [already && `Already without any loss: ${already.safe}`, lost.length && `Weak parts: ${lost.join(', ')}`].filter(Boolean).join('. '),
      weak.map((w) => w.line).join(' '),
      data,
    )
  },
}
