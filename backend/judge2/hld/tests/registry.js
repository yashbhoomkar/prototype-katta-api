'use strict'
// Why this file exists: the registry of test kinds (22 section 8, TestKind: `{ id, paramsSchema, run(ctx, params) -> outcome }`;
// section 9, O: a new generic test is one file in kinds/ and one line here, and no runner changes). A kind knows its own scenario and
// checks and nothing of rows, verdicts or screens. The requirement rules of shape/ are filed here as kinds too, because a
// problem-specific row names them the same way (`kind: durable_write`).
const load = require('./kinds/load')
const headroom = require('./kinds/headroom')
const hotKey = require('./kinds/hotKey')
const burst = require('./kinds/burst')
const growth = require('./kinds/growth')
const unitDown = require('./kinds/unitDown')
const zoneDown = require('./kinds/zoneDown')
const chaos = require('./kinds/chaos')
const backlog = require('./kinds/backlog')
const { ruleKind } = require('./kinds/ruleKind')
const { REQUIREMENT_RULES } = require('../shape')

// Why keyed by each kind's own id: one source of truth for the name, so a row's `kind:` cannot drift from the file
const KINDS = Object.freeze(
  Object.fromEntries([load, headroom, hotKey, burst, growth, unitDown, zoneDown, chaos, backlog, ...Object.values(REQUIREMENT_RULES).map(ruleKind)].map((k) => [k.id, Object.freeze(k)])),
)

module.exports = { KINDS }
