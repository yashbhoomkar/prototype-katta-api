'use strict'
// Why this file exists: TTLs, schedules and now() must not read the real time, or two runs of the same submission
// would differ (JUDGE.md 6). One virtual clock, moved only by the "advance" step.
const { CLOCK_START } = require('./constants')

const UNITS = { ms: 0.001, s: 1, m: 60, h: 3600, d: 86400 }

// "10m", "30s", "1500ms", "2h", "1d" or a plain number of seconds: the forms a scenario author writes for "advance".
// A bad value throws, so a typo in a judge file fails loudly instead of advancing by zero.
const parseDuration = (value) => {
  if (typeof value === 'number' && Number.isFinite(value) && value >= 0) return value
  const match = typeof value === 'string' ? /^(\d+(?:\.\d+)?)(ms|s|m|h|d)$/.exec(value) : null
  if (!match) throw new Error(`bad duration ${JSON.stringify(value)}`)
  return Number(match[1]) * UNITS[match[2]]
}

class Clock {
  // why a start argument: tests of TTLs read better from a small number than from the real start time
  constructor(start = CLOCK_START) {
    this.start = start
    this.t = start
  }

  // seconds since the epoch, as a float, like Python's time.time()
  now() {
    return this.t
  }

  // why seconds as a float: sub-second TTLs and "1500ms" steps stay exact enough, and Python reads it directly
  advance(seconds) {
    this.t += seconds
  }
}

module.exports = { Clock, parseDuration }
