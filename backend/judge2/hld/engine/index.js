'use strict'
// Why this file exists: one place that says what the engine offers, so the judge (phase H6) and the tests import from
// `judge2/hld/engine` and not from its internal files (the same habit as load/index.js).
const { runSteady, analyseLoad, normalizeScenario, HOP_MS, BUSY_CAP, DOWN_WAIT_MS } = require('./steady')
const { breakingPoint } = require('./breakingPoint')
const { runTimeline, TIMELINE_DEFAULTS } = require('./timeline')
const { busiestOfRole, errorSeries, maxErrorRate, timeToRecover, peakQueue, maxP99Ms } = require('./summary')
const { erlangC, p99WaitMs, TAIL, MAX_RHO } = require('./queueing')
const { KIND_OPS, opFor, isKeyed, unitsFor } = require('./ops')

module.exports = {
  runSteady,
  breakingPoint,
  runTimeline,
  TIMELINE_DEFAULTS,
  busiestOfRole,
  errorSeries,
  maxErrorRate,
  timeToRecover,
  peakQueue,
  maxP99Ms,
  analyseLoad,
  normalizeScenario,
  erlangC,
  p99WaitMs,
  KIND_OPS,
  opFor,
  unitsFor,
  isKeyed,
  HOP_MS,
  BUSY_CAP,
  DOWN_WAIT_MS,
  TAIL,
  MAX_RHO,
}
