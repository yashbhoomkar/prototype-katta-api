'use strict'
// Why this file exists: the registry of faults (22 section 8, Fault contract `{ id, apply(engine, params, at) }`; section 9, O: adding a
// fault is a new file and a line here, and no engine file changes). The engine takes this object as `options.faults`; it never
// imports a fault, so the engine knows no fault by name.
const kill = require('./kill')
const slow = require('./slow')
const flush = require('./flush')
const zoneDown = require('./zoneDown')
const partition = require('./partition')

// Why keyed by each fault's own id: one source of truth for the name, so a scenario's `fault: 'kill'` can never drift from the file
const FAULTS = Object.freeze(Object.fromEntries([kill, slow, flush, zoneDown, partition].map((f) => [f.id, Object.freeze(f)])))

module.exports = { FAULTS }
