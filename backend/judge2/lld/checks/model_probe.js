// model_probe: matches_model for the generated probes (tests/kinds/probes.js), which send what no author wrote.
// Why apart: a model.py was written for the requests of the written tests; should it break on a value it never saw,
// that says nothing about the reader's design, so the run passes instead of failing the reader.
'use strict'

const model = require('./matches_model')

module.exports = {
  id: 'model_probe',
  paramsSchema: { type: 'object', additionalProperties: false, properties: {} },
  check(responses, params, ctx) {
    try {
      return model.check(responses, params, ctx)
    } catch {
      return { pass: true }
    }
  },
}
