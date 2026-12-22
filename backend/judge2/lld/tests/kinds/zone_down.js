// TestKind `zone_down` (L-G15): each zone is lost in turn; the rest still works and holds the peak.
'use strict'

const { generate, run } = require('../retest')
const { settledProblem, alreadyOver } = require('./unit_down')
const { scenario, zonesOf } = require('../../engine/state')
const { FAULTS } = require('../../faults')
const { percent, overload } = require('../../engine/explain')

module.exports = {
  id: 'zone_down',
  paramsSchema: { type: 'object' },
  generate: (ctx) => generate(ctx),
  run: run((given) => {
    const { design, costs } = given
    const over = alreadyOver(given)
    if (over) return over
    for (const zone of zonesOf(design)) {
      const engine = scenario(design)
      FAULTS.zone_down.applyToEngine(engine, { zone }, 0)
      const found = settledProblem(given, engine.events)
      if (!found) continue
      return `Without zone ${zone}: ${found.failed ? `${percent(found.failed)} of requests fail. ` : ''}${found.top.busy > 1 ? overload(design, costs, found.result, found.top) : 'A part has all its units in that zone.'}`
    }
    return null
  }),
}
