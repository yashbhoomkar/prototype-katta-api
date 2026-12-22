// Fault `kill` (23-LLD-JUDGE-PLAN.md section 9): every part of `params.kinds` stops, or only copy `params.copy` of it
// (L-G09 kills the caches, L-G12 one server copy). Reuses each simulator's Failable.kill.
// The engine's half (L-G15): `params.units` units of the part `params.part` die.
'use strict'

module.exports = {
  id: 'kill',
  // Why by kind: a generic test never knows the names on a reader's canvas
  applyToWorld: (world, params) => world.parts.filter((p) => params.kinds.includes(p.kind)).map((p) => ({ part: p.name, action: 'kill', ...(params.copy === undefined ? {} : { args: { copy: params.copy } }) })),
  // Why by name here: the re-test has chosen the part from the reader's own design
  applyToEngine: (engine, params, at) => engine.lose(params.part, params.units, at),
}
