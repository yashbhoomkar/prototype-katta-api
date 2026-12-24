// Fault `restart` (23-LLD-JUDGE-PLAN.md section 9): every part that runs the reader's code restarts, losing its memory
// (L-G04). Reuses each simulator's restart.
// Why only applyToWorld: the engine's half arrives in L10.
'use strict'

// Why these three: they are the parts with process memory; a function's restart makes every environment cold
const CODE_KINDS = Object.freeze(['server', 'function', 'worker', 'data-pipeline'])

module.exports = {
  id: 'restart',
  CODE_KINDS,
  // Why all of them: a deploy restarts everything that runs the reader's code
  applyToWorld: (world) => world.parts.filter((p) => CODE_KINDS.includes(p.kind)).map((p) => ({ part: p.name, action: 'restart' })),
}
