// equals: values from a test's responses are all the same (23 section 9's Check list; for example "a code always
// opens the same URL": the URL of two opens, captured, compared).
// Why a list and not left/right: the same rule over three opens is one check, not two.
const { resolve, canonical } = require('./values')

module.exports = {
  id: 'equals',
  // Why at least two: one value always equals itself, which would hide a test mistake.
  paramsSchema: { type: 'object', additionalProperties: false, required: ['values'], properties: { values: { type: 'array', minItems: 2 } } },
  // Why a missing capture fails first: comparing undefined would report a difference that is really a missing value
  check(responses, params) {
    const values = params.values.map((raw) => [raw, resolve(raw, responses.bindings)])
    const missing = values.find(([, v]) => v === undefined)
    if (missing) return { pass: false, reason: `${missing[0]} was never captured` }
    const first = canonical(values[0][1])
    const other = values.find(([, v]) => canonical(v) !== first)
    if (!other) return { pass: true }
    return { pass: false, reason: `${values[0][0]} is ${first} but ${other[0]} is ${canonical(other[1])}; they must be equal` }
  },
}
