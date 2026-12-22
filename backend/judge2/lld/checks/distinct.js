// distinct: values the reader generated are all different (the URL shortener's L-S-us-08: "no code is ever given to
// two links").
// Why a check and not an expect: an expect compares one response with what the test wrote; two generated codes are
// both unknown to the test, so only a rule over the captures can say they differ.
const { resolve, canonical } = require('./values')

module.exports = {
  id: 'distinct',
  // Why at least two values: one value is trivially distinct, which would hide a test mistake.
  paramsSchema: { type: 'object', additionalProperties: false, required: ['values'], properties: { values: { type: 'array', minItems: 2 } } },
  // Why canonical text as the key: two equal values of any JSON type must collide, whatever their key order
  check(responses, params) {
    const seen = new Map()
    for (const raw of params.values) {
      const value = resolve(raw, responses.bindings)
      if (value === undefined) return { pass: false, reason: `${raw} was never captured` }
      const key = canonical(value)
      if (seen.has(key)) return { pass: false, reason: `${seen.get(key)} and ${raw} are both ${key}; they must differ` }
      seen.set(key, raw)
    }
    return { pass: true }
  },
}
