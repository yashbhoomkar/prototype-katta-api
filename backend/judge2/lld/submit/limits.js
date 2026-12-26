'use strict'
// Why this file exists: every number of Submit for LLD in one place (21 section 11: one at a time, 10 a minute, 100 a day,
// counted on their own), so the route, the queue, the runner job, the tests and the docs name the same figures.
module.exports = Object.freeze({
  // 21 section 11
  PER_MINUTE: 10,
  PER_DAY: 100,
  MINUTE_MS: 60 * 1000,
  DAY_MS: 24 * 60 * 60 * 1000,
  // Why 10: one Submit takes about 5 to 20 s of one CPU, so a longer line means minutes of waiting and the page should say "busy"
  MAX_WAITING: 10,
  BUSY_RETRY_AFTER: 30,
  PENDING_RETRY_AFTER: 5,
  // Why 512 KB: the files (200 KB, more once escaped as JSON) plus the drawing; checked by the parser before anything is read
  BODY_LIMIT: 512 * 1024,
  // Why these: a real design has tens of parts; the caps only stop a request whose work would be absurd before it is queued
  MAX_PARTS: 100,
  MAX_ARROWS: 500,
  MAX_SERVES: 100,
  // Why the HLD judge's own ceiling for a size: the gate only opens for a drawing that passed there, so a smaller cap here
  // would refuse a drawing the reader was told passed; the worker's memory and time limits bound the work itself
  SIZE_MAX: 1000000,
  // Why 100 files, 64 KB each, 200 KB together: the old judge's total; the biggest design of the 12 problems is far below
  MAX_FILES: 100,
  MAX_FILE_BYTES: 64 * 1024,
  MAX_FILES_BYTES: 200 * 1024,
  MAX_NAME: 128,
  // Why 20: the reader's history of Submits on one problem stays bounded; the Solved mark is kept apart (model.js)
  MAX_PER_PROBLEM: 20,
  // Why 90 s: a whole suite took 1 to 14 s here (calibration), and the VPS has one slower, shared CPU; a run past this
  // is stopped as Time Limit Exceeded
  BACKSTOP_MS: 90 * 1000,
  // Why apart and not counted against the reader: loading Pyodide in the fresh worker is the judge's own time
  LOAD_BACKSTOP_MS: 30 * 1000,
  // Why 130 s: load and judging backstops plus the trip, so the API never gives up on a run the runner will still answer
  RUNNER_TIMEOUT_MS: 130 * 1000,
  // Why 125 s: a runner that judges in a child process (JUDGE_CHILD=1) kills one that is still alive after this: past
  // both backstops, so they decide first, and short of the API's timeout, so the API still gets an answer
  CHILD_LIMIT_MS: 125 * 1000,
  // Why 2 s: an answered child only has to exit
  CHILD_GRACE_MS: 2000,
  // Why longer than the call: a healthy run never expires; a vanished one is noticed within a lease and one sweep
  LEASE_MS: 150 * 1000,
  SWEEP_MS: 15 * 1000,
  // Why 2 and 3: the second failed run ends as Judge Error; the third restart does, so a row that crashes the API cannot loop
  MAX_ATTEMPTS: 2,
  MAX_RESTARTS: 3,
  // Why: a busy runner answers at once, so asking again straight away would spin; a failed one is left alone a moment
  BUSY_RETRY_MS: 3000,
  FAILED_RETRY_MS: 2000,
  // C++ (38 section 9.3). Why 10 a minute: a reader who fixes one error after another; a compile takes about a second
  COMPILES_PER_MINUTE: 10,
  COMPILES_PER_HOUR: 60,
  HOUR_MS: 60 * 60 * 1000,
  MAX_COMPILES_WAITING: 10,
  COMPILER_RETRY_AFTER: 5,
  // Why 30 s: a compile ends itself after 20 s (cpp/compile.js); this is for a service that says nothing. Two of them (one that is
  // running, then a Submit's own) fit well inside a lease
  COMPILER_TIMEOUT_MS: 30 * 1000,
})
