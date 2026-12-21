// at_most_one_success: of the requests sent at once, no more than one succeeds (23 section 7.2, "A rider is never
// assigned to two orders at once: two assigns of one rider, at once, give at most one 200").
// Why it exists beside exactly_one_success: two racing requests may both be refused for a reason of their own (the
// rider went off shift), and only a double success breaks the rule.
const { isSuccess } = require('./values')

module.exports = {
  id: 'at_most_one_success',
  // Why `status`: the success status the description gives; left out, any 2xx counts.
  paramsSchema: { type: 'object', additionalProperties: false, properties: { status: { type: 'integer', minimum: 200, maximum: 299 } } },
  // Why refused at load without at_once: see exactly_one_success.
  use: (params, test) => (test.atOnceIndex === null ? 'at_most_one_success counts the requests of an at_once step; this test has none' : null),
  // Why over atOnce only: the steps before and after the race are single requests, judged by their own expects
  check(responses, params = {}) {
    const wins = responses.atOnce.filter((r) => isSuccess(r, params.status)).length
    if (wins <= 1) return { pass: true }
    const what = params.status === undefined ? 'a success' : String(params.status)
    return { pass: false, reason: `${wins} of the ${responses.atOnce.length} requests sent at once got ${what}; at most one may` }
  },
}
