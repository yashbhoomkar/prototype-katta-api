// Fault `kill` (23-LLD-JUDGE-PLAN.md section 9): every part of `params.kinds` stops, or only copy `params.copy` of it
// (L-G09 kills the caches, L-G12 one server copy). Reuses each simulator's Failable.kill.
// Why only applyToWorld: the engine's half arrives in L10.
'use strict'

module.exports = {
  id: 'kill',
  // Why by kind: a generic test never knows the names on a reader's canvas
  applyToWorld: (world, params) => world.parts.filter((p) => params.kinds.includes(p.kind)).map((p) => ({ part: p.name, action: 'kill', ...(params.copy === undefined ? {} : { args: { copy: params.copy } }) })),
}
