// L-G06 (23-LLD-JUDGE-PLAN.md section 7.1): requests to an endpoint marked safe to retry are sent twice: the same
// response and no second effect (the test's later steps still expect what they did).
'use strict'

const { isSend, sourceSteps, withSteps } = require('./common')

// The endpoint of a step in problem.yaml. Why by "METHOD path": it is how a step names it (tests/steps.js)
const endpointOf = (problem, step) => (problem.endpoints || []).find((e) => `${e.method} ${e.path}` === step.endpoint)
const safe = (problem, step) => isSend(step) && !!(endpointOf(problem, step) || {}).safe_to_retry

module.exports = {
  id: 'retry',
  appliesTo: (test, problem) => test.steps.some((s) => safe(problem, s)),
  transform(test, { problem }) {
    const steps = []
    for (const s of sourceSteps(test)) {
      steps.push(s)
      if (!safe(problem, s)) continue
      // Why only the described fields and the error code: extra fields are free (21 section 13 row 12), so a request
      // id in the body must not fail a correct design
      const body = (endpointOf(problem, s).response || {}).body
      const fields = [...Object.keys((body && body.fields) || {}), 'error']
      steps.push({ ...s, origin: null, at: s.origin, captures: [], sameAs: steps.length - 1, fields })
    }
    return withSteps(test, steps)
  },
}
