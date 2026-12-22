// exactly_one_success: of the requests sent at once, exactly one succeeds (23 section 7.2, "Two creates with one
// alias at once: exactly one succeeds"; the URL shortener's L-S-us-07).
// Why apart from at_most_one_success: where every racing request asks for something one of them must get (a free
// alias), none succeeding is as wrong as two; where all may legitimately lose, at_most_one_success is the rule.
const { isSuccess } = require('./values')

module.exports = {
  id: 'exactly_one_success',
  // Why `status`: the success status the description gives (201 for a create); left out, any 2xx counts.
  paramsSchema: { type: 'object', additionalProperties: false, properties: { status: { type: 'integer', minimum: 200, maximum: 299 } } },
  // Why refused at load without at_once: the rule is about requests at the same time, so a test without them has
  // nothing to count and would pass or fail by accident.
  use: (params, test) => (test.atOnceIndex === null ? 'exactly_one_success counts the requests of an at_once step; this test has none' : null),
  // Why over atOnce only: the steps before and after the race are single requests, judged by their own expects
  check(responses, params = {}) {
    const wins = responses.atOnce.filter((r) => isSuccess(r, params.status)).length
    if (wins === 1) return { pass: true }
    const what = params.status === undefined ? 'a success' : String(params.status)
    return { pass: false, reason: `${wins} of the ${responses.atOnce.length} requests sent at once got ${what}; exactly one must` }
  },
}
