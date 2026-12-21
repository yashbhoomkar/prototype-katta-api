// same_response: two steps of a test got the same response, status and body (23 section 7.1 L-G06, "Retry is safe:
// same response"; 21 section 3.1, "A retried request must give the same answer").
// Why step indexes: a retry is "this step again", and the test's author knows which steps those are; the index is
// checked when the problem loads, so a wrong one fails CI, not a reader's run.
const { canonical } = require('./values')

module.exports = {
  id: 'same_response',
  paramsSchema: {
    type: 'object', additionalProperties: false, required: ['steps'],
    properties: { steps: { type: 'array', minItems: 2, items: { type: 'integer', minimum: 0 } } },
  },
  // Why each index must be a send: an advance or an at_once has no one response to compare.
  use(params, test) {
    const bad = params.steps.find((i) => !test.steps[i] || test.steps[i].type !== 'send')
    return bad === undefined ? null : `same_response: step ${bad} is not a send of this test (steps count from 0)`
  },
  // Why status and body only: headers may differ between two honest answers (a date), the API's answer may not
  check(responses, params) {
    const [first, ...rest] = params.steps
    const want = responses.steps[first]
    if (!want) return { pass: false, reason: `step ${first} was not run` }
    const key = (r) => canonical({ status: r.status, body: r.body })
    for (const i of rest) {
      const got = responses.steps[i]
      if (!got) return { pass: false, reason: `step ${i} was not run` }
      if (key(got) !== key(want)) return { pass: false, reason: `step ${i} answered ${key(got)}, but step ${first} answered ${key(want)}; a retry must give the same answer` }
    }
    return { pass: true }
  },
}
