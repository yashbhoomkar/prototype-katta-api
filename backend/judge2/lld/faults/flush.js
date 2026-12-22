// Fault `flush` (23-LLD-JUDGE-PLAN.md section 9): every part of `params.kinds` is emptied (L-G05 empties the caches).
// Reuses each simulator's Stateful.flush.
// The engine's half (L-G15): the cache `params.part` is emptied and fills again as its keys are read.
'use strict'

module.exports = {
  id: 'flush',
  // Why by kind: see kill.js
  applyToWorld: (world, params) => world.parts.filter((p) => params.kinds.includes(p.kind)).map((p) => ({ part: p.name, action: 'flush' })),
  // Why by name here: see kill.js
  applyToEngine: (engine, params, at) => engine.flush(params.part, at),
}
