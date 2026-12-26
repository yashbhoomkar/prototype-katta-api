// The faults registry (23-LLD-JUDGE-PLAN.md sections 8 and 9): Fault { id, applyToWorld(world, params, at) -> actions,
// applyToEngine(engine, params, at) }; a fault has the halves something uses.
// A test step { type: 'fault', fault, params } is turned into the world's actions when the test runs.
// Why at run time: which parts exist (and their names) is the reader's design, unknown when the test is made.
'use strict'

// Why frozen: the registry is shared by every suite in the process
const FAULTS = Object.freeze(Object.fromEntries([
  require('./fail_next'),
  require('./kill'),
  require('./restart'),
  require('./flush'),
  require('./deliver_twice'),
  require('./slow'),
  require('./zone_down'),
  require('./stand_in'),
  require('./client'),
  require('./lag'),
].map((f) => [f.id, f])))

// The executor's steps with each fault step turned into the actions of this design (katta/testrun.py "actions").
// Why `at` passed: a fault may depend on where in the test it happens (the engine's half will)
function resolveFaults(python, parts) {
  return python.map((step, at) => (step.fault ? { actions: FAULTS[step.fault].applyToWorld({ parts }, step.params || {}, at), ...(step.keep && { keep: true }) } : step))
}

module.exports = { FAULTS, resolveFaults }
