// Fault `deliver_twice` (23-LLD-JUDGE-PLAN.md section 9): from now on every queue delivers each message twice (L-G07).
// Reuses the queue simulator's Duplicating switch.
// Why only applyToWorld: the engine's half arrives in L10.
'use strict'

module.exports = {
  id: 'deliver_twice',
  // Why queues only: the plan's words, "every queue delivers each message twice"
  applyToWorld: (world) => world.parts.filter((p) => p.kind === 'queue').map((p) => ({ part: p.name, action: 'deliver_twice' })),
}
