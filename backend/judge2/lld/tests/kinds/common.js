// The row rules all three kinds share, beyond tests.schema.json. Why here and not in that schema: they are limits of
// the executor (katta/testrun.py, race.py), not of the test language, and they go away when the executor grows.
//
// Why at most one at_once per test: race.py replays one group of racing requests per schedule.
// Why exactly two sends in it: race.py enumerates the schedules (both orders, single and double switches) only for two
// requests; more need explicit schedules, which no test needs yet. Decided by Claude, owner to confirm.
// Why every `type` is spelt out: the registries compile with ajv's strict mode, which refuses a keyword whose type is
// implied, so a typo in a schema fails at start-up instead of checking nothing.
const AT_ONCE_LIMITS = Object.freeze({
  properties: {
    steps: {
      type: 'array',
      contains: { type: 'object', required: ['at_once'] },
      minContains: 0,
      maxContains: 1,
      items: {
        type: 'object',
        if: { type: 'object', required: ['at_once'] },
        then: { type: 'object', properties: { at_once: { type: 'array', maxItems: 2 } } },
      },
    },
  },
})

module.exports = { AT_ONCE_LIMITS }
