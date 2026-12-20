'use strict'
// Why this file exists: ProblemSpec, DesignGraph, Paths and DeclaredCosts are shared between the shape rules, the engine and the
// tests; one of them changing a field in place would change what the others see. Frozen objects make that a loud error instead
// of a wrong verdict, and make "same input twice gives deep-equal output" easy to trust.

// Why recursive and in place: the builders create their objects fresh, so there is nothing else holding them; copying would
// only spend time. Already-frozen values are skipped, so a frozen part shared by two parents is walked once.
function deepFreeze(value) {
  if (value === null || typeof value !== 'object' || Object.isFrozen(value)) return value
  for (const key of Object.keys(value)) deepFreeze(value[key])
  return Object.freeze(value)
}

module.exports = { deepFreeze }
