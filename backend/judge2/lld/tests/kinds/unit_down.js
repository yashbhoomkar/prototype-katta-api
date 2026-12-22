// TestKind `unit_down` (L-G15): each part on a request path loses one copy, replica or node, or all of it if it has
// one; every endpoint still works and holds the peak. Every weak part is named in one result.
'use strict'

const { generate, run } = require('../retest')
const { evaluate, busiestPool } = require('../../engine/steady')
const { scenario } = require('../../engine/state')
const { FAULTS } = require('../../faults')
const { percent, overload, unitWord } = require('../../engine/explain')

// Why far past any failover: the question is whether one unit less is enough, not how long the change takes
const SETTLED_S = 3600

// The parts with units that a request passes before its answer, sorted.
function onPath(design, costs) {
  const names = new Set(costs.endpoints.flatMap((e) => e.calls).map((r) => r.part))
  return [...names].filter((n) => design.parts.has(n) && !design.parts.get(n).model.regional && !design.parts.get(n).model.consumer).sort()
}

// The design before anything is lost, when it is already past a limit: losing a unit then explains nothing.
function alreadyOver(given) {
  const found = settledProblem(given, [])
  return found && found.top.busy > 1 ? `Before anything fails the design is already past a limit. ${overload(given.design, given.costs, found.result, found.top)}` : null
}

// What is wrong with the settled design after `events`, or null.
function settledProblem({ design, costs, goals }, events) {
  const result = evaluate(design, costs, goals, { events, t: SETTLED_S, replace: false })
  const top = busiestPool(result.pools)
  if (result.errorRate > goals.maxErrorRate) return { failed: result.errorRate, result, top }
  return top && top.busy > 1 ? { failed: 0, result, top } : null
}

module.exports = {
  id: 'unit_down',
  onPath,
  settledProblem,
  alreadyOver,
  paramsSchema: { type: 'object' },
  generate: (ctx) => generate(ctx),
  run: run((given) => {
    const { design, costs } = given
    const over = alreadyOver(given)
    if (over) return over
    const weak = []
    for (const name of onPath(design, costs)) {
      const engine = scenario(design)
      FAULTS.kill.applyToEngine(engine, { part: name, units: 1 }, 0)
      const found = settledProblem(given, engine.events)
      if (!found) continue
      const part = design.parts.get(name)
      weak.push(found.failed && part.perGroup === 1
        ? `${name} has one ${unitWord(part)}${part.groups > 1 ? ' per shard' : ''}; without it ${percent(found.failed)} of requests fail. Add one.`
        : `Without one ${unitWord(part)} of ${name}: ${overload(design, costs, found.result, found.top)}`)
    }
    return weak.length ? weak.join(' ') : null
  }),
}
