// matches_schema: a step's response has the status and the fields and types of a payload shape (21 section 3.2;
// extra fields pass, 21 section 13 row 12). It is how L-G01 judges each endpoint's example (contract/shapes.js).
// Why the shape in the parameters and not an endpoint name: a check sees only responses (23 section 9, Check), and the
// shape is plain data, so the generated L-G01 rows carry the endpoint's response shape from problem.yaml itself.
const { shapeProblems } = require('../contract/payload')

module.exports = {
  id: 'matches_schema',
  paramsSchema: {
    type: 'object', additionalProperties: false, required: ['shape'],
    properties: {
      // Why only "an object with a type": the shape language is problem.yaml's, already checked by check-problem.js.
      shape: { type: 'object', required: ['type'], properties: { type: { type: 'string' } } },
      status: { type: 'integer', minimum: 100, maximum: 599 },
      // Why optional: the last send of the test is the usual one (the example after its set-up).
      step: { type: 'integer', minimum: 0 },
    },
  },
  // Why each index must be a send: only a send has a response to compare.
  use(params, test) {
    const index = params.step === undefined ? test.lastSendIndex : params.step
    return test.steps[index] && test.steps[index].type === 'send' ? null : `matches_schema: step ${index} is not a send of this test`
  },
  // Why the status before the body: an error body never has the success fields, so its problems would only be noise
  check(responses, params) {
    const index = params.step === undefined ? responses.lastSendIndex : params.step
    const got = responses.steps[index]
    if (!got) return { pass: false, reason: `step ${index} was not run` }
    if (params.status !== undefined && got.status !== params.status) return { pass: false, reason: `status ${got.status}, expected ${params.status}` }
    const problems = shapeProblems(params.shape, got.body)
    if (!problems.length) return { pass: true }
    return { pass: false, reason: problems.map((p) => `${p.at}: ${p.message}`).join('; ') }
  },
}
