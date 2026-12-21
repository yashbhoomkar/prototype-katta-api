// TestKind `invariant` (23 section 7.2): a rule that must hold over all responses of a test, requests sent at once
// included ("a code always opens the same URL", "a rider is never assigned to two orders at once").
// Why `check` is required: without the rule an invariant is only an example (tests.schema.json says so too; repeated
// here so a generated row, which never passes through that schema, obeys it as well).
const { AT_ONCE_LIMITS } = require('./common')
const { runTest } = require('../run')

module.exports = {
  id: 'invariant',
  paramsSchema: { type: 'object', required: ['check'], ...AT_ONCE_LIMITS },
  // Why the shared runner: every kind runs its steps the same way and returns the same outcome (23 section 10, L)
  run: runTest,
}
