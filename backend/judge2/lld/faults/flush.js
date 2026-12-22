// Fault `flush` (23-LLD-JUDGE-PLAN.md section 9): every part of `params.kinds` is emptied (L-G05 empties the caches).
// Reuses each simulator's Stateful.flush.
// Why only applyToWorld: the engine's half arrives in L10.
'use strict'

module.exports = {
  id: 'flush',
  // Why by kind: see kill.js
  applyToWorld: (world, params) => world.parts.filter((p) => params.kinds.includes(p.kind)).map((p) => ({ part: p.name, action: 'flush' })),
}
