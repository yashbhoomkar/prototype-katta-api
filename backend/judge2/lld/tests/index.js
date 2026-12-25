// The test-kind registry (23-LLD-JUDGE-PLAN.md sections 8 and 9): TestKind { id, paramsSchema, run(ctx, test) }.
// `run` returns { failure, traces }, which tests/result.js turns into the TestResult of section 3.
// Why a registry: a new kind (load, chaos, ... in L10) is one file and one line here,
// and the runner never asks which kind a row is.
const Ajv2020 = require('ajv/dist/2020')

// Why frozen: the registry is shared by every suite in the process, and no caller may add or swap a kind at run time
const KINDS = Object.freeze(Object.fromEntries([
  require('./kinds/example'),
  require('./kinds/invariant'),
  require('./kinds/race'),
  require('./kinds/model_sequences'),
  require('./kinds/probes'),
  require('./kinds/fault_sweep'),
  require('./kinds/query_plan'),
  require('./kinds/load'),
  require('./kinds/headroom'),
  require('./kinds/hot_key'),
  require('./kinds/growth'),
  require('./kinds/unit_down'),
  require('./kinds/zone_down'),
  require('./kinds/chaos'),
  require('./kinds/backlog'),
].map((k) => [k.id, k])))

// Why compiled once per process and lazily: see checks/index.js.
let validators = null
// Why one validator per kind: each kind owns its row schema (23 section 9, TestKind)
function rowValidator(id) {
  if (!validators) {
    const ajv = new Ajv2020({ allErrors: true, strict: true, strictRequired: false })
    validators = Object.fromEntries(Object.values(KINDS).map((k) => [k.id, ajv.compile(k.paramsSchema)]))
  }
  return validators[id]
}

// The load-time problems of one raw row against its kind, as messages (23 section 9, step 2).
function kindProblems(row) {
  if (!KINDS[row.kind]) return [`no test kind ${JSON.stringify(row.kind)} (the kinds are ${Object.keys(KINDS).join(', ')})`]
  const validate = rowValidator(row.kind)
  if (validate(row)) return []
  // Why reworded and filtered: ajv reports an if/then miss and each step a `contains` tried as errors of their own;
  // the author needs the one rule that was broken, once.
  const out = new Set()
  for (const e of validate.errors) {
    if (e.keyword === 'if' || e.schemaPath.includes('/contains/')) continue
    if (e.keyword === 'contains') out.add(e.params.maxContains !== undefined && e.params.minContains === 0 ? 'a test has at most one at_once step' : `a ${row.kind} test needs an at_once step`)
    else if (e.keyword === 'maxItems') out.add('an at_once step sends exactly two requests for now')
    else out.add(`${row.kind} test${e.instancePath}: ${e.message}`)
  }
  return [...out]
}

module.exports = { KINDS, getKind: (id) => KINDS[id], kindProblems }
