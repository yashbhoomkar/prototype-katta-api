'use strict'
// H-G01. Why this rule exists: every caller the description lists (a phone, a marketing tool) must be drawn, with an arrow out of
// it. A caller with no arrow can send nothing, so no request of its endpoints could ever be judged.
// It reads the drawing and the problem only (no paths), so it still gives its answer when every other rule has failed.
module.exports = {
  id: 'H-G01',
  title: 'Callers on the canvas',
  why: 'Each caller in the description must be drawn and must have an arrow out, or none of its requests can reach the design.',
  severity: 'error',
  check(design, spec) {
    const findings = []
    for (const caller of spec.callers) {
      const clients = design.parts.filter((p) => p.route === 'source' && p.caller === caller.id)
      if (clients.length === 0) {
        findings.push({ code: 'caller_missing', caller: caller.id, message: `${caller.name} is not on the canvas. Add it as a caller.` })
      } else if (!clients.some((c) => design.arrows.some((a) => a.from === c.id))) {
        findings.push({ code: 'caller_no_arrow', caller: caller.id, part: clients[0].id, message: `${caller.name} has no arrow going out of it, so its requests go nowhere.` })
      }
    }
    return findings
  },
}
