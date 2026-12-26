'use strict'
// Why this file exists: the registry of shape rules (22 section 8, ShapeRule contract; section 9, O: a new rule is one new file and a
// line here, and no runner changes). A ShapeRule is { id, title, why, severity, check(design, spec, derived, params) -> findings[] }:
//   * `design` is the DesignGraph, `spec` the ProblemSpec, `derived` is { paths, costs, capacity } (the route and costs steps), `params` is
//     the row's own settings (a requirement rule's endpoint and seconds). The plan's contract names `design` and `problem`;
//     `derived` and `params` are extra arguments so a rule need not run the route step again.
//   * a finding is { code, message, part?, endpoint?, ... }; the message is a sentence the reader can act on.
//   * severity 'error' makes the rule a failing test (a Design Error); 'warning' only adds a note to the result (21 row 5).
// Two kinds are filed here. GENERIC rules (H-G01 to H-G05, H-G18 and the warning) run for every problem. REQUIREMENT rules
// (`requirement: true`) are problem-specific: a test row names one (`kind: durable_write`) and says which endpoint.
const callersOnCanvas = require('./callersOnCanvas')
const endpointsServed = require('./endpointsServed')
const workCanBeDone = require('./workCanBeDone')
const queuesHaveReaders = require('./queuesHaveReaders')
const withinCaps = require('./withinCaps')
const itemsFit = require('./itemsFit')
const unusedParts = require('./unusedParts')
const durableWrite = require('./durableWrite')
const atomicWrite = require('./atomicWrite')
const fanoutWithin = require('./fanoutWithin')
const durableAsync = require('./durableAsync')

// Why an array for the generic rules: the order is the order the reader sees the results in (H-G01 first)
const GENERIC_RULES = Object.freeze([callersOnCanvas, endpointsServed, workCanBeDone, queuesHaveReaders, withinCaps, itemsFit, unusedParts])
// Why keyed by id: a test row finds its rule by name
const REQUIREMENT_RULES = Object.freeze(Object.fromEntries([durableWrite, atomicWrite, fanoutWithin, durableAsync].map((r) => [r.id, r])))

// Why one function: the generic rules are run together, once per drawing, and the runner wants each rule's findings under its
// own id. `check` is called with an empty params object: a generic rule has no settings.
function runGenericRules(design, spec, derived) {
  return GENERIC_RULES.map((rule) => ({ rule, findings: rule.check(design, spec, derived, {}) }))
}

module.exports = { GENERIC_RULES, REQUIREMENT_RULES, runGenericRules }
