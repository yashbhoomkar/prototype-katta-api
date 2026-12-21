// TestKind `example` (23 section 7.2): steps with expected responses ("create, then open: 200 with the URL").
// Why a check is still allowed: an example may add a rule over its responses (L-G01 adds matches_schema).
const { AT_ONCE_LIMITS } = require('./common')
const { runTest } = require('../run')

module.exports = {
  id: 'example',
  paramsSchema: { type: 'object', ...AT_ONCE_LIMITS },
  // Why the shared runner: every kind runs its steps the same way and returns the same outcome (23 section 10, L)
  run: runTest,
}
