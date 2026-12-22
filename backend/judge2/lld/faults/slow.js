// Fault `slow` (23-LLD-JUDGE-PLAN.md section 9): the part `params.part` runs `params.factor` times slower, so it also
// does that much less a second. Why only the engine's half: no generic test of the Python world needs it yet.
'use strict'

module.exports = {
  id: 'slow',
  applyToEngine: (engine, params, at) => engine.slow(params.part, params.factor, at),
}
