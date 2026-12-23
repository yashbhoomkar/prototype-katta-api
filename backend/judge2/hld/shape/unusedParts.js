'use strict'
// H-Q5 (21 section 13, row 5). Why this rule exists, and why it only warns: a part that no request uses is almost always a
// drawing mistake (an arrow left out), but it costs the design nothing, so it is a warning for the reader and never a failure.
// A part is used when some endpoint's path goes through it, or when a serving part calls it (directly or through other parts).
const { splitAtQueues, arrowsFrom, splitsAtQueue } = require('./graph')
const { costRowsFor } = require('../load/problemSpec')

module.exports = {
  id: 'H-Q5',
  title: 'Parts that nothing uses',
  why: 'A part no request goes through is probably a missing arrow; it is shown as a warning, never as a failure.',
  severity: 'warning',
  check(design, spec, derived) {
    const used = new Set()
    // Why: a worker whose arrow points AT its queue is called by nobody, yet does the problem's later work
    const out = splitsAtQueue(spec, design) ? arrowsFrom(design) : null
    const byId = new Map(design.parts.map((p) => [p.id, p]))
    for (const path of derived.paths) {
      // Why: a worker that only looks at a table is used when this endpoint leaves work there
      const pickUp = costRowsFor(spec, path.endpoint).some((r) => r.later)
      const onPath = new Set(path.nodes.map((n) => n.part))
      for (const n of path.nodes) used.add(n.part)
      for (const s of path.serving) {
        for (const c of s.calls) used.add(c.part)
        if (!out) continue
        const split = splitAtQueues(design, byId, out, s.part, s.calls.map((c) => c.part), onPath, { pickUp })
        for (const id of [...split.readers, ...split.behind]) used.add(id)
      }
    }
    const callerIds = new Set(spec.callers.map((c) => c.id))
    const findings = []
    for (const p of design.parts) {
      if (p.route === 'source') {
        // a caller the problem does not have is as pointless as an unused part
        if (!callerIds.has(p.caller)) findings.push({ code: 'unknown_caller', part: p.id, message: `${p.name} stands for "${p.caller}", which is not a caller of this problem.` })
      } else if (!used.has(p.id)) {
        findings.push({ code: 'unused_part', part: p.id, message: `${p.name} is not used by any request.` })
      }
    }
    return findings
  },
}
