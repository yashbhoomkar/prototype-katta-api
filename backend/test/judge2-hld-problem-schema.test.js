// tests: the problem description schema and its checker (backend/scripts/check-problem.js), and the HLD judge's own file schemas
// (backend/judge2/hld/schema/). Why: problem.yaml is read by the page and BOTH judges, so a broken one must fail here with a
// message naming the exact field; and the HLD files must reject the mistakes that would make a judged result unattributable.
const { test } = require('node:test')
const assert = require('node:assert')
const fs = require('fs')
const os = require('os')
const path = require('path')
const { spawnSync } = require('child_process')
const YAML = require('yaml')
const Ajv2020 = require('ajv/dist/2020')
const { checkProblems, matchShape } = require('../scripts/check-problem')

const SCHEMA = path.join(__dirname, '..', '..', 'content', 'problems2', 'problem.schema.json')
const GOOD = path.join(__dirname, 'fixtures', 'problems2', 'tiny', 'problem.yaml')
const SCRIPT = path.join(__dirname, '..', 'scripts', 'check-problem.js')
const HLD_SCHEMAS = path.join(__dirname, '..', 'judge2', 'hld', 'schema')

// parsed once; each test clones it so one broken copy never leaks into the next
const goodDoc = YAML.parse(fs.readFileSync(GOOD, 'utf8'))
const clone = () => structuredClone(goodDoc)

// Why: a throwaway content folder per test (schema copied in, as in the real folder), so tests can write broken copies without
// touching the repository; the folder name is the slug, which the checker compares with the file's slug.
function withRoot(mutate, { slug = 'tiny', extra } = {}) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'problems2-'))
  fs.copyFileSync(SCHEMA, path.join(root, 'problem.schema.json'))
  const doc = clone()
  if (mutate) mutate(doc)
  fs.mkdirSync(path.join(root, slug))
  fs.writeFileSync(path.join(root, slug, 'problem.yaml'), YAML.stringify(doc))
  if (extra) extra(root)
  return root
}

// Why: most tests need only "the lines the checker printed for this broken copy"
function errorsFor(mutate, opts) {
  const root = withRoot(mutate, opts)
  try {
    return checkProblems(root, root).errors
  } finally {
    fs.rmSync(root, { recursive: true, force: true })
  }
}

// Why: asserting on a substring of one line keeps tests stable if another, unrelated message is added, while still pinning the
// field and the reason the author will read.
function assertHasError(lines, fieldPart, msgPart) {
  assert.ok(
    lines.some((l) => l.includes(fieldPart) && l.includes(msgPart)),
    `expected an error with "${fieldPart}" and "${msgPart}", got:\n${lines.join('\n')}`,
  )
}

test('the good fixture passes the checker with no errors', () => {
  assert.deepStrictEqual(errorsFor(null), [])
})

test('an error line names the file and the field', () => {
  const lines = errorsFor((d) => (d.endpoints[0].traffic_share = 0.5))
  assert.ok(lines.every((l) => /^tiny[\\/]problem\.yaml: [^:]+: /.test(l)), lines.join('\n'))
})

test('traffic shares that do not sum to 1 are rejected', () => {
  assertHasError(errorsFor((d) => (d.endpoints[0].traffic_share = 0.5)), 'traffic_share', 'must sum to 1')
})

test('a caller that endpoints name but callers does not list is rejected', () => {
  assertHasError(errorsFor((d) => (d.endpoints[0].called_by = ['tablet'])), 'endpoints[0].called_by[0]', 'caller "tablet" is not listed')
})

test('a caller that no endpoint uses is rejected', () => {
  assertHasError(errorsFor((d) => d.callers.push({ id: 'ghost', name: 'Ghost' })), 'callers[2].id', 'not called_by any endpoint')
})

test('two endpoints with the same method and path are rejected', () => {
  const lines = errorsFor((d) => {
    d.endpoints[1].method = 'GET'
    d.endpoints[1].path = '/notes/{id}'
  })
  assertHasError(lines, 'endpoints[1].path', 'duplicate endpoint "GET /notes/{id}"')
})

test('an error listed without its status is rejected by the schema', () => {
  assertHasError(errorsFor((d) => delete d.endpoints[0].errors[0].status), 'endpoints[0].errors[0].status', 'is required')
})

test('an error code listed twice is rejected', () => {
  const lines = errorsFor((d) => d.endpoints[0].errors.push({ status: 410, code: 'not_found', when: 'again' }))
  assertHasError(lines, 'endpoints[0].errors[1].code', 'listed twice')
})

test('an example that breaks a limit of its own request shape is rejected', () => {
  const lines = errorsFor((d) => (d.endpoints[0].examples[0].request.path.id = 'ab'))
  assertHasError(lines, 'endpoints[0].examples[0].request.path.id', 'shorter than min_length 4')
})

test('an example response with a missing field, a wrong type or an unknown field is rejected', () => {
  const lines = errorsFor((d) => {
    d.endpoints[0].examples[0].response.body = { id: 7, extra: true }
  })
  assertHasError(lines, 'response.body.id', 'expected a string, got number')
  assertHasError(lines, 'response.body.text', 'required field is missing')
  assertHasError(lines, 'response.body.extra', 'field is not in the shape')
})

test('an error example whose status and code are not listed is rejected', () => {
  const lines = errorsFor((d) => (d.endpoints[0].examples[1].response = { status: 410, body: { error: 'gone' } }))
  assertHasError(lines, 'endpoints[0].examples[1].response', 'not the success response nor a listed error')
})

test('every endpoint needs an example of its success response', () => {
  const lines = errorsFor((d) => d.endpoints[0].examples.shift())
  assertHasError(lines, 'endpoints[0].examples', 'no example shows the success response')
})

test('a path placeholder without a declared path parameter is rejected, and so is the reverse', () => {
  assertHasError(errorsFor((d) => (d.endpoints[0].path = '/notes/{id}/{rev}')), 'endpoints[0].request.path_params', 'path has {rev}')
  assertHasError(errorsFor((d) => (d.endpoints[0].path = '/notes')), 'path_params.id', 'path has no {id}')
})

test('a shape with contradictory limits or a bad regular expression is rejected', () => {
  const lines = errorsFor((d) => {
    Object.assign(d.endpoints[0].request.path_params.id, { min_length: 9, max_length: 4, pattern: '([' })
  })
  assertHasError(lines, 'path_params.id', 'min_length is greater than max_length')
  assertHasError(lines, 'path_params.id', 'not a valid regular expression')
})

test('a slug that differs from its folder name is rejected', () => {
  assertHasError(errorsFor(null, { slug: 'other' }), 'slug', 'must equal the folder name "other"')
})

test('the schema rejects a missing version, an unknown field and HLD-only data in the description', () => {
  assertHasError(errorsFor((d) => delete d.version), 'version', 'is required')
  assertHasError(errorsFor((d) => (d.traffic.cache_hit_ratio = 0.9)), 'traffic.cache_hit_ratio', 'unknown field')
  assertHasError(errorsFor((d) => (d.endpoints[0].costs = ['cache.get'])), 'endpoints[0].costs', 'unknown field')
})

test('the schema rejects a shape that mixes in another type\'s limits', () => {
  const lines = errorsFor((d) => (d.endpoints[1].response.body.fields.id = { type: 'string', min: 1 }))
  assertHasError(lines, 'min', 'unknown field')
})

test('a key skew flatter than uniform is rejected', () => {
  assertHasError(errorsFor((d) => (d.key_skew = { top_fraction: 0.5, top_share: 0.1 })), 'key_skew.top_share', 'flatter than uniform')
})

test('a YAML syntax error or duplicate key is one error line, not a crash', () => {
  const root = withRoot(null)
  try {
    fs.writeFileSync(path.join(root, 'tiny', 'problem.yaml'), 'version: 1\nversion: 2\n')
    const { errors } = checkProblems(root, root)
    assert.strictEqual(errors.length, 1)
    assertHasError(errors, 'problem.yaml', 'YAML error')
  } finally {
    fs.rmSync(root, { recursive: true, force: true })
  }
})

test('a problem folder without problem.yaml is an error', () => {
  const root = withRoot(null, { extra: (r) => fs.mkdirSync(path.join(r, 'empty')) })
  try {
    assertHasError(checkProblems(root, root).errors, 'empty', 'problem.yaml is missing')
  } finally {
    fs.rmSync(root, { recursive: true, force: true })
  }
})

test('the checker is neutral: whatever is in hld/ or lld/ is never read', () => {
  // Why: D14 says neither judge owns problem.yaml, so the shared checker must not depend on either judge's files
  const root = withRoot(null, {
    extra: (r) => {
      fs.mkdirSync(path.join(r, 'tiny', 'hld'))
      fs.writeFileSync(path.join(r, 'tiny', 'hld', 'hld.yaml'), 'not: [valid')
      fs.mkdirSync(path.join(r, 'tiny', 'lld'))
      fs.writeFileSync(path.join(r, 'tiny', 'lld', 'tests.visible.yaml'), ': : :')
    },
  })
  try {
    assert.deepStrictEqual(checkProblems(root, root).errors, [])
  } finally {
    fs.rmSync(root, { recursive: true, force: true })
  }
})

test('a content folder that does not exist yet passes with nothing checked', () => {
  assert.deepStrictEqual(checkProblems(path.join(os.tmpdir(), 'problems2-does-not-exist')), { errors: [], checked: 0 })
})

test('the command exits 1 with one line per error on a broken problem, and 0 on a good one', () => {
  const bad = withRoot((d) => {
    d.endpoints[0].traffic_share = 0.5
    d.endpoints[0].called_by = ['tablet']
  })
  const good = withRoot(null)
  try {
    const failed = spawnSync(process.execPath, [SCRIPT, bad], { encoding: 'utf8' })
    assert.strictEqual(failed.status, 1)
    const lines = failed.stderr.trim().split('\n')
    assert.ok(lines.some((l) => l.includes('must sum to 1')))
    assert.ok(lines.some((l) => l.includes('is not listed in callers')))
    assert.match(lines[lines.length - 1], /^check-problem: 2 error\(s\) in 1 problem\(s\)$/)
    const passed = spawnSync(process.execPath, [SCRIPT, good], { encoding: 'utf8' })
    assert.strictEqual(passed.status, 0, passed.stderr)
  } finally {
    fs.rmSync(bad, { recursive: true, force: true })
    fs.rmSync(good, { recursive: true, force: true })
  }
})

test('every problem.yaml in content/problems2 passes (the same check CI runs)', () => {
  // Why: the real folder is checked in the normal test run too, so a bad description cannot reach main even if the CI step is removed
  const { errors } = checkProblems()
  assert.deepStrictEqual(errors, [])
})

test('the shape matcher covers every type: list, null, boolean, number and enum', () => {
  const run = (shape, value) => {
    const out = []
    matchShape(shape, value, 'v', (f, m) => out.push(`${f} ${m}`))
    return out
  }
  assert.deepStrictEqual(run({ type: 'list', items: { type: 'integer', min: 1 }, max_items: 2 }, [1, 2]), [])
  assert.strictEqual(run({ type: 'list', items: { type: 'integer', min: 1 }, max_items: 2 }, [1, 0, 3]).length, 2)
  assert.deepStrictEqual(run({ type: 'null' }, null), [])
  assert.strictEqual(run({ type: 'boolean' }, 'yes').length, 1)
  assert.strictEqual(run({ type: 'integer' }, 1.5).length, 1)
  assert.deepStrictEqual(run({ type: 'number', max: 2 }, 1.5), [])
  assert.strictEqual(run({ type: 'string', enum: ['a', 'b'] }, 'c').length, 1)
  assert.deepStrictEqual(run({ type: 'object', fields: { a: { type: 'string', optional: true } } }, {}), [])
})

// ---- the HLD judge's own file schemas -------------------------------------------------------------------------------

// Why: the same options as the checker, so a schema that compiles here compiles in CI and in the judge's loader
const hldValidator = (name) => {
  const ajv = new Ajv2020({ allErrors: true, strict: true, strictRequired: false })
  return ajv.compile(JSON.parse(fs.readFileSync(path.join(HLD_SCHEMAS, name), 'utf8')))
}

const minimalHld = () => ({
  tests_version: 1,
  costs: { 'GET /notes/{id}': [{ role: 'db', op: 'read', count: 1 }] },
})

test('hld.schema.json accepts a minimal hld.yaml and rejects one missing tests_version', () => {
  const validate = hldValidator('hld.schema.json')
  assert.ok(validate(minimalHld()), JSON.stringify(validate.errors))
  const broken = minimalHld()
  delete broken.tests_version
  assert.strictEqual(validate(broken), false)
  assert.ok(validate.errors.some((e) => e.keyword === 'required' && e.params.missingProperty === 'tests_version'))
})

test('hld.schema.json accepts counts scaled by a hidden number, hidden numbers and generic settings or skips', () => {
  const validate = hldValidator('hld.schema.json')
  const doc = minimalHld()
  doc.costs['GET /notes/{id}'] = [
    { role: 'cache', op: 'get', count: 1 },
    { role: 'db', op: 'read', count: { factor: 'cache_hit_ratio', complement: true } },
    { role: 'cache', op: 'set', count: { times: 1, factor: 'cache_hit_ratio', complement: true } },
  ]
  doc.hidden = { cache_hit_ratio: { value: 0.9, why: 'most opens hit a few popular notes' } }
  doc.generic = {
    'H-G08': { settings: { multiplier: 5 }, why: 'match day rush is 5 x' },
    'H-G17': { skip: true, why: 'this problem has no queue' },
  }
  assert.ok(validate(doc), JSON.stringify(validate.errors))
})

test('hld.schema.json rejects an unknown role, a generic entry without a reason, and one with both skip and settings', () => {
  const validate = hldValidator('hld.schema.json')
  const badRole = minimalHld()
  badRole.costs['GET /notes/{id}'][0].role = 'cach'
  assert.strictEqual(validate(badRole), false)
  const noWhy = minimalHld()
  noWhy.generic = { 'H-G17': { skip: true } }
  assert.strictEqual(validate(noWhy), false)
  const both = minimalHld()
  both.generic = { 'H-G08': { skip: true, settings: { multiplier: 5 }, why: 'x' } }
  assert.strictEqual(validate(both), false)
  const noCosts = { tests_version: 1 }
  assert.strictEqual(validate(noCosts), false)
})

// Intent: CI refuses the same mistakes the loader does where a schema can say them (21 section 13, rows 73 and 74)
test('hld.schema.json accepts `bytes` and `or` on a row and refuses a bad size or alternative', () => {
  const validate = hldValidator('hld.schema.json')
  const withRow = (extra) => {
    const doc = minimalHld()
    Object.assign(doc.costs['GET /notes/{id}'][0], extra)
    return validate(doc)
  }
  assert.ok(withRow({ bytes: 1, or: ['object_store', 'search'] }), JSON.stringify(validate.errors))
  for (const bad of [{ bytes: 0 }, { bytes: 1.5 }, { bytes: '10' }, { or: [] }, { or: 'object_store' }, { or: ['cache'] }, { or: ['cdn'] }, { or: ['server'] }, { or: ['disk'] }, { or: ['search', 'search'] }]) {
    assert.strictEqual(withRow(bad), false, JSON.stringify(bad))
  }
})

const goodTest = () => ({
  id: 'H-S-notes-01',
  title: 'A viral note',
  why: 'One note shared widely takes a third of all reads; one cache node must hold it',
  kind: 'hot_key',
  load: { endpoint: 'GET /notes/{id}', share: 0.3, minutes: 5 },
  expect: { max_busy: 1, p99_within_target: true },
  catches: ['wrong/one-small-cache-node'],
})

test('tests.schema.json accepts a test with a witness and rejects one without', () => {
  const validate = hldValidator('tests.schema.json')
  assert.ok(validate([goodTest()]), JSON.stringify(validate.errors))
  const noWitness = goodTest()
  noWitness.catches = []
  assert.strictEqual(validate([noWitness]), false)
  const noCatches = goodTest()
  delete noCatches.catches
  assert.strictEqual(validate([noCatches]), false)
  const noLoadFaultRule = goodTest()
  delete noLoadFaultRule.load
  assert.strictEqual(validate([noLoadFaultRule]), false)
  const rule = goodTest()
  delete rule.load
  rule.kind = 'durable_write'
  rule.rule = { name: 'durable_write', endpoint: 'POST /notes' }
  rule.expect = { rule_holds: true }
  assert.ok(validate([rule]), JSON.stringify(validate.errors))
})

const goodDesign = () => ({
  expect: 'correct',
  why: 'a server with a cache and a replicated database in two zones',
  parts: [
    { id: 'phone', kind: 'client', name: 'Phone', caller: 'phone' },
    { id: 'app', kind: 'server', name: 'App', zone: 'za', sizes: { copies: 3 }, serves: ['GET /notes/{id}', 'POST /notes'] },
    { id: 'db', kind: 'sql-database', name: 'Notes DB', zone: null, sizes: { replicas: 1 } },
  ],
  arrows: [
    { from: 'phone', to: 'app' },
    { from: 'app', to: 'db' },
  ],
})

test('design.schema.json: a wrong design needs must_fail and a correct one must not have it', () => {
  const validate = hldValidator('design.schema.json')
  assert.ok(validate(goodDesign()), JSON.stringify(validate.errors))
  const wrong = goodDesign()
  wrong.expect = 'wrong'
  assert.strictEqual(validate(wrong), false)
  wrong.must_fail = ['H-S-notes-01']
  assert.ok(validate(wrong), JSON.stringify(validate.errors))
  const correctWithFail = goodDesign()
  correctWithFail.must_fail = ['H-G06']
  assert.strictEqual(validate(correctWithFail), false)
})
