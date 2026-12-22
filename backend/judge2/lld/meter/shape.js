// The check of the MeasuredCosts shape (schema/measured.schema.json), for the meter's tests and the engine's.
// Why apart from the meter: the meter does not check its own output on every Run; the tests do, once per change.
'use strict'

const Ajv2020 = require('ajv/dist/2020')

// Why compiled once and lazily: see checks/index.js
let validate = null
// The problems of one MeasuredCosts, as "path message" lines; empty when it has the shape.
function shapeProblems(costs) {
  validate = validate || new Ajv2020({ allErrors: true, strict: true, strictRequired: false, allowUnionTypes: true }).compile(require('../schema/measured.schema.json'))
  return validate(costs) ? [] : validate.errors.map((e) => `${e.instancePath} ${e.message}`)
}

module.exports = { shapeProblems }
