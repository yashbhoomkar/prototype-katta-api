'use strict'
// H-G05. Why this rule exists: the problem sets the most copies, replicas, nodes and shards one part may have, and how many
// parts the drawing may hold, so a design cannot "pass" by buying an absurd amount of everything. The loader only checks that a
// size is a sensible number; whether it is within THIS problem's caps is judged here.
const SIZES = Object.freeze(['copies', 'replicas', 'nodes', 'shards'])

module.exports = {
  id: 'H-G05',
  title: 'Within the caps',
  why: "Every size must be within the problem's caps, or a design could pass by buying without limit.",
  severity: 'error',
  check(design, spec) {
    const findings = []
    for (const p of design.parts) {
      for (const size of SIZES) {
        const cap = spec.caps[size]
        if (p.sizes[size] !== undefined && p.sizes[size] > cap) {
          findings.push({ code: 'over_cap', part: p.id, size, message: `${p.name} (${p.id}) has ${p.sizes[size]} ${size}; the most one part may have is ${cap}.` })
        }
      }
    }
    // Why not the callers: they are given by the problem, not drawn by the reader, so they are not "parts" the cap limits
    const drawn = design.parts.filter((p) => p.route !== 'source').length
    if (spec.caps.parts !== null && drawn > spec.caps.parts) {
      findings.push({ code: 'too_many_parts', message: `The drawing has ${drawn} parts besides the callers; the most allowed is ${spec.caps.parts}.` })
    }
    return findings
  },
}
