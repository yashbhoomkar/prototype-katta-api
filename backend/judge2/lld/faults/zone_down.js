// Fault `zone_down` (23-LLD-JUDGE-PLAN.md section 9): every unit in the zone `params.zone` dies at once.
// Why only the engine's half: the Python world has no zones.
'use strict'

module.exports = {
  id: 'zone_down',
  applyToEngine: (engine, params, at) => engine.loseZone(params.zone, at),
}
