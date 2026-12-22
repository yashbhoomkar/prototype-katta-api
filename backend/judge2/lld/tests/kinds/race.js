// TestKind `race` (23 section 7.2, the L5 replay of katta/race.py): requests sent at once, switched at every call to
// another part; every schedule must meet the expectations and the check.
// Why its own kind when invariants may race too: a race test exists to show the switching (it needs an at_once and a
// check), and the result screen tells the reader it ran under every schedule.
const { AT_ONCE_LIMITS } = require('./common')
const { runTest } = require('../run')

module.exports = {
  id: 'race',
  paramsSchema: {
    type: 'object',
    required: ['check'],
    allOf: [{ type: 'object', ...AT_ONCE_LIMITS }, { type: 'object', properties: { steps: { type: 'array', contains: { type: 'object', required: ['at_once'] } } } }],
  },
  // Why the shared runner: every kind runs its steps the same way and returns the same outcome (23 section 10, L)
  run: runTest,
}
