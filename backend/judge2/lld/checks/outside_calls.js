// outside_calls: what the outside service was asked and what it did, over the whole test (21-JUDGE-REWRITE.md section
// 4.1). "One push per notification" and "a failed push is tried again" cannot be read from the service's own answers.
// Why from the stand-in's log: it is the provider's side, which the reader's code cannot change.
const { canonical } = require('./values')

// Why these outcomes: the two in which the provider did the work, whether or not its answer arrived. A replayed
// Idempotency-Key did nothing new.
const DONE = new Set(['done', 'dropped_after_work'])
// Why a shared shape: each bound is optional, and a test says only what the description promises
const RANGE = { type: 'object', additionalProperties: false, minProperties: 1, properties: { at_least: { type: 'integer', minimum: 0 }, at_most: { type: 'integer', minimum: 0 } } }

// Why words and not a boolean: the reason tells the reader which bound `count` broke ("at least 2", "at most 3")
function broken(count, range) {
  if (range.at_least !== undefined && count < range.at_least) return `at least ${range.at_least}`
  if (range.at_most !== undefined && count > range.at_most) return `at most ${range.at_most}`
  return null
}

module.exports = {
  id: 'outside_calls',
  paramsSchema: {
    type: 'object', additionalProperties: false, minProperties: 1,
    properties: { done: { type: 'integer', minimum: 0 }, calls: RANGE, per_key: RANGE },
  },
  // Why refused in a race: every order would need its own copy of the provider's log, and no test needs that yet
  use: (params, test) => (test.steps.some((s) => s.at_once) ? 'outside_calls cannot judge a test with at_once' : null),
  // What the runner asks each part after the last step (tests/run.js)
  actions: (parts) => parts.filter((p) => p.kind === 'external-service').map((p) => ({ part: p.name, action: 'snapshot' })),
  check(responses, params) {
    const calls = responses.outside
    const done = calls.filter((c) => DONE.has(c.outcome)).length
    if (params.done !== undefined && done !== params.done) return { pass: false, reason: `the outside service did the work ${done} times; it must be ${params.done}` }
    const wrong = params.calls && broken(calls.length, params.calls)
    if (wrong) return { pass: false, reason: `the outside service got ${calls.length} calls; it must be ${wrong}` }
    if (!params.per_key) return { pass: true }
    // Why a call without a key is grouped by what it asks: it is the same request made again. Why the hash of the body
    // and not its logged text: the text is cut short (parts/outside.py)
    const groups = new Map()
    for (const call of calls) {
      const key = call.idempotency_key ? `the Idempotency-Key ${call.idempotency_key}` : canonical([call.method, call.path, call.body_hash ?? null])
      // Why the words apart from the key: the reader is shown the request's text, which the hash says nothing of
      const what = call.idempotency_key ? key : `the request ${canonical([call.method, call.path, call.body ?? null])}`
      groups.set(key, { what, count: (groups.get(key)?.count || 0) + 1 })
    }
    for (const { what, count } of groups.values()) {
      const bound = broken(count, params.per_key)
      if (bound) return { pass: false, reason: `the outside service got ${count} calls with ${what}; it must be ${bound}` }
    }
    return { pass: true }
  },
}
