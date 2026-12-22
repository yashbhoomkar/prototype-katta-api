// "1d" -> 86400000, the clock move of a test or of a setting (tests.schema.json, advance).
// Why its own module: the tests' loader (tests/steps.js) and the settings' check (load/genericTests.js) both read it, and
// the first already requires the second.
'use strict'

// Why integer milliseconds: the simulated clock counts them, so a unit is a factor
const UNIT_MS = Object.freeze({ ms: 1, s: 1000, m: 60_000, h: 3_600_000, d: 86_400_000 })

// The milliseconds of `text`, or null. Why null and not a throw: the caller says where the bad value is
function durationMs(text) {
  const m = typeof text === 'string' ? /^([1-9][0-9]*)(ms|s|m|h|d)$/.exec(text) : null
  return m ? Number(m[1]) * UNIT_MS[m[2]] : null
}

module.exports = { durationMs }
