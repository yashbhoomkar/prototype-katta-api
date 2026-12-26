'use strict'
// Why this file exists: every test of one judgement needs the same derived things (paths, costs, the engine's input) and several ask
// the engine the same question (the peak, a hot key). Building them once per drawing and remembering each engine answer means a
// drawing is routed once and the peak is simulated once, however many tests look at it (22 section 1 / CLAUDE.md rule 1: do
// expensive work once). A context is built per drawing and thrown away with it, so nothing leaks from one reader's drawing to another's.
const { computePaths } = require('../route')
const { computeCosts } = require('../costs')
const { runSteady, runTimeline, busiestOfRole, analyseLoad } = require('../engine')
const { FAULTS } = require('../faults')

// Why JSON as the key: a Scenario is plain data built by code in a fixed key order, so equal scenarios give equal text
const keyOf = (value) => JSON.stringify(value ?? null)

// Why one context per drawing: the steady run and the timelines are the costly part and several tests need the same one, so each is computed once, on first use, and shared
function makeContext({ spec, design, capacity }) {
  const paths = computePaths(spec, design)
  const costs = computeCosts(spec, design, paths)
  const input = { spec, design, paths, costs, capacity }
  const steadyMemo = new Map()
  const timelineMemo = new Map()
  let loaded = null
  return {
    spec,
    design,
    capacity,
    paths,
    costs,
    input,
    // `derived` is what the shape rules take (they never run the engine)
    // Why the capacity too: the item size rule reads each kind's largest item from it
    derived: { paths, costs, capacity },
    // Why memoised: H-G06, H-G07 and H-G14's "busiest store" all start from the peak
    steady(scenario) {
      const k = keyOf(scenario)
      if (!steadyMemo.has(k)) steadyMemo.set(k, runSteady(input, scenario))
      return steadyMemo.get(k)
    },
    // Why the fault registry is passed here: the engine imports no fault (22 section 9, O), so the one place that wires them is this
    timeline(scenario, options) {
      const k = keyOf([scenario, options])
      if (!timelineMemo.has(k)) timelineMemo.set(k, runTimeline(input, scenario, { faults: FAULTS, ...options }))
      return timelineMemo.get(k)
    },
    // Why here: the busiest part of a role at the peak is how a test picks "the busiest store"; the same answer for every test
    busiest(role) {
      return busiestOfRole(this.steady({ multiplier: 1 }), role)
    },
    // Why the engine's own list: a zone "holding no part" is not a zone (22 section 6.1, H-G13), and the engine decides which
    // parts hold anything, so the test asks the same function the fault will ask
    zones() {
      loaded ??= analyseLoad(input, { multiplier: 1 })
      return [...new Set(loaded.parts.map((p) => p.part.zone).filter((z) => z !== null))].sort()
    },
    // Why: the parts the engine knows (clients, external parts and kinds with no capacity row are not among them); a fault that names
    // any other part throws in the engine, so a test resolves its target against this list, not against the whole drawing
    engineParts() {
      loaded ??= analyseLoad(input, { multiplier: 1 })
      return loaded.parts.map((p) => p.part)
    },
    // Why: parts that carry any work (they appear in the DeclaredCosts), in drawing order; "each part on a path" means these
    loadedParts() {
      const ids = new Set(costs.flatMap((c) => c.rows.map((r) => r.part)))
      return design.parts.filter((p) => ids.has(p.id))
    },
    // Why here: the same rule as the zone_down fault (engine `managedOne`): a regional one-unit managed part has no unit of the
    // reader's to lose, so "one unit down" would mean "the whole service", which no design could survive
    isManagedOne(part) {
      return part.zone === null && part.capKind !== null && capacity.kinds[part.capKind].unitsFrom === 'one'
    },
  }
}

module.exports = { makeContext }
