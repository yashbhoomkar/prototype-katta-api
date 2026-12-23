// Fault `deliver_twice` (23-LLD-JUDGE-PLAN.md section 9): from now on every queue and stream delivers each message twice
// (L-G07). Reuses the simulators' Duplicating switch.
// Why only applyToWorld: the engine's half arrives in L10.
'use strict'

module.exports = {
  id: 'deliver_twice',
  // Why these two: they promise delivery at least once, so a second copy is something a real consumer gets
  applyToWorld: (world) => world.parts.filter((p) => p.kind === 'queue' || p.kind === 'event-stream').map((p) => ({ part: p.name, action: 'deliver_twice' })),
}
