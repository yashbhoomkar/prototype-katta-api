'use strict'
// Why this file exists: the registry of checks (22 section 8: `{ id, check(report, params) -> pass or a reason }`; section 9, O: a
// new check is one file and one line here). A test kind runs the engine and then asks checks about the report; a check knows
// nothing of tests, verdicts or screens. Each returns { pass: true } or { pass: false, reason, safe, ... }: `reason` carries
// numbers for a test the reader may see, `safe` is the same sentence without any (for a hidden test).
const underBusy = require('./underBusy')
const withinTarget = require('./withinTarget')
const recoversWithin = require('./recoversWithin')
const drainsWithin = require('./drainsWithin')

// Why keyed by each check's own id: one source of truth for the name, so a test's `checks: [under_busy]` cannot drift from the file
const CHECKS = Object.freeze(Object.fromEntries([underBusy, withinTarget, recoversWithin, drainsWithin].map((c) => [c.id, Object.freeze(c)])))

module.exports = { CHECKS }
