// The checks registry (23-LLD-JUDGE-PLAN.md sections 8 and 9): Check { id, paramsSchema, use?, check(responses,
// params) -> { pass: true } | { pass: false, reason } }. A test names a check (`check: distinct` or `{ name, params }`).
// Why a registry: a new check is one new file and one line here (23 section 8, "Code change: one new file"); nothing
// else in the judge names a check.
//
// What a check sees, `responses`: { steps: [{ status, body, error } | null per step], atOnce: [responses of the at_once
// sends] | [], bindings: { capture: value }, lastSendIndex, events: [each request with its answer] }; a third argument
// { runtime, model } only for a check that asks the behaviour model. Why plain data: the browser and the server run the same
// checks on the same JSON, and a check can never reach a world or a part.
// `use(params, test)` (optional) is the load-time rule a parameter schema cannot say, for example "this test needs an
// at_once"; it returns a message or null.
const Ajv2020 = require('ajv/dist/2020')

// Why frozen: the registry is shared by every suite in the process, and no caller may add or swap a check at run time
const CHECKS = Object.freeze(Object.fromEntries([
  require('./exactly_one_success'),
  require('./at_most_one_success'),
  require('./distinct'),
  require('./equals'),
  require('./same_response'),
  require('./matches_schema'),
  require('./matches_model'),
  require('./outside_calls'),
  require('./model_probe'),
  require('./unguessable'),
].map((c) => [c.id, c])))

// Why compiled once per process and lazily: problems load many times in the tests and once per server start.
let validators = null
// Why one validator per check: each check owns its parameter schema (23 section 9, Check)
function paramValidator(id) {
  if (!validators) {
    const ajv = new Ajv2020({ allErrors: true, strict: true })
    validators = Object.fromEntries(Object.values(CHECKS).map((c) => [c.id, ajv.compile(c.paramsSchema)]))
  }
  return validators[id]
}

// A test row's `check` as { name, params }. Why: the tests' grammar allows a bare name for a check with no parameters.
const normalCheck = (check) => (check === undefined || check === null ? null : typeof check === 'string' ? { name: check, params: {} } : { name: check.name, params: check.params || {} })

// The load-time problems of one test's check, as messages. Why at load (23 section 9, step 2): a bad parameter must
// fail when the problem loads, in CI, not halfway through a reader's run.
function checkProblems(check, test) {
  const found = CHECKS[check.name]
  if (!found) return [`no check named ${JSON.stringify(check.name)} (the checks are ${Object.keys(CHECKS).join(', ')})`]
  const validate = paramValidator(check.name)
  if (!validate(check.params)) return validate.errors.map((e) => `${check.name} params${e.instancePath}: ${e.message}`)
  const use = found.use ? found.use(check.params, test) : null
  return use ? [use] : []
}

module.exports = { CHECKS, getCheck: (name) => CHECKS[name], normalCheck, checkProblems }
