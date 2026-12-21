// tests: response shapes and problem-specific tests (plan phase L8, 23-LLD-JUDGE-PLAN.md sections 3, 4, 7, 8 and 9;
// 21-JUDGE-REWRITE.md sections 7.1 to 7.4): the test-kind and check registries, L-G01 and L-G02 made from
// problem.yaml, the runner (a fresh seeded world per test through main.py), the TestResults and the verdicts.
// The URL shortener's files and designs are read, never changed: its calibration is L8's "done when".
const { test, before } = require('node:test')
const assert = require('node:assert')
const fs = require('fs')
const path = require('path')
const YAML = require('yaml')
const { getPythonRuntime, loadLatencyTable } = require('./judge2LldKit')
const { loadSuite, prepareSuite } = require('../judge2/lld/runner/suite')
const { judgeDesign } = require('../judge2/lld/runner/runner')
const { CHECKS, checkProblems } = require('../judge2/lld/checks')
const { KINDS } = require('../judge2/lld/tests')
const { shapeRows, endpointIndex, breakValue, names } = require('../judge2/lld/contract/shapes')
const { shapeProblems } = require('../judge2/lld/contract/payload')
const { failureVerdict, resultVerdict } = require('../judge2/lld/verdict/verdict')
const { normalizeRow, expectProblem } = require('../judge2/lld/tests/steps')

before(async () => { await getPythonRuntime() })

const ROOT = path.join(__dirname, '../../content/problems2/url-shortener')
const DESIGNS = path.join(ROOT, 'lld/designs')
const LATENCY = loadLatencyTable()
const SUITE = loadSuite('url-shortener')
const read = (name) => YAML.parse(fs.readFileSync(path.join(ROOT, name), 'utf8'))

// Why the brief's small canvas: both callers into one load balancer, two server copies, the database and, for the
// designs that have one, the cache (the same drawing the wiring tests build every correct design on).
const LB_YAML = 'load_balancer:\n  rules:\n    - forward_to: link_server\n  target_groups:\n    link_server: {}\n'
function design(name, edit = (f) => f) {
  const dir = path.join(DESIGNS, name)
  const files = { 'lb.yaml': LB_YAML }
  for (const f of fs.readdirSync(dir)) if (f !== 'README') files[f] = fs.readFileSync(path.join(dir, f), 'utf8')
  const parts = [
    { id: 'phone', kind: 'client', caller: 'customer' }, { id: 'marketing', kind: 'client', caller: 'marketing' },
    { id: 'lb', kind: 'load-balancer' }, { id: 'link_server', kind: 'server', sizes: { copies: 2 } },
  ]
  const arrows = [{ from: 'phone', to: 'lb' }, { from: 'marketing', to: 'lb' }, { from: 'lb', to: 'link_server' }]
  for (const [file, id, kind] of [['links_db.sql', 'links_db', 'sql-database'], ['link_cache.yaml', 'link_cache', 'cache']]) {
    if (files[file]) { parts.push({ id, kind }); arrows.push({ from: 'link_server', to: id }) }
  }
  return { canvas: { parts, arrows }, files: edit(files) }
}
// Why Submit's set ('all'): the calibration covers the hidden tests too (23 section 8, rule 2)
async function judge(name, { suite = SUITE, include = 'all', edit } = {}) {
  return judgeDesign({ ...design(name, edit), suite, runtime: await getPythonRuntime(), latency: LATENCY, include })
}
const listed = (group) => fs.readdirSync(path.join(DESIGNS, group)).sort()
const failing = (result) => result.results.filter((r) => r.status === 'fail')

// ---- the calibration: L8's "done when" -----------------------------------------------------------------------------

// Why: 23 section 8 rule 2 and 21 section 7.3: every correct design passes every test (L-G01, L-G02 and every visible
// and hidden L-S test), so the judge forces no single answer; and no generated case of this problem is skipped.
test('URL shortener: every correct design passes L-G01, L-G02 and every visible and hidden L-S test', async () => {
  const ids = SUITE.tests.filter((t) => t.layer === 'L-S').map((t) => t.id)
  assert.deepStrictEqual(ids, ['L-S-us-01', 'L-S-us-02', 'L-S-us-03', 'L-S-us-04', 'L-S-us-05', 'L-S-us-06', 'L-S-us-07', 'L-S-us-08'])
  assert.ok(listed('correct').length >= 3)
  for (const name of listed('correct')) {
    const r = await judge(`correct/${name}`)
    assert.deepStrictEqual(failing(r).map((x) => x.summary), [], name)
    assert.deepStrictEqual(r.results.filter((x) => x.status === 'skip').map((x) => x.case), [], name)
    assert.strictEqual(r.results.length, SUITE.tests.length, name)
    assert.deepStrictEqual([r.verdict, r.stage, r.testsVersion], ['Accepted', null, 1], name)
    assert.deepStrictEqual(r.endpoints, { 'GET /links/{code}': 'passed', 'POST /links': 'passed' }, name)
  }
})

// Why: 23 section 8 rule 1: a test's witness really fails it; and each wrong design's README says it fails exactly
// those problem tests, so no L-S test it is not named in may fail it either (a test that fails honest code by
// accident would show up here).
test('URL shortener: every wrong design fails exactly the L-S tests whose catches name it', async () => {
  const tests = SUITE.tests.filter((t) => t.layer === 'L-S')
  for (const name of listed('wrong')) {
    const r = await judge(`wrong/${name}`)
    const expected = tests.filter((t) => t.catches.includes(`wrong/${name}`)).map((t) => t.id)
    assert.ok(expected.length, `${name} is the witness of no test`)
    assert.deepStrictEqual(failing(r).filter((x) => x.layer === 'L-S').map((x) => x.id), expected, name)
    assert.notStrictEqual(r.verdict, 'Accepted', name)
  }
})

// Why: 23 section 4 step 4: stage 3 failures are Wrong Response, stage 4 ones Wrong Answer, an exception escaping the
// handler is Runtime Error, whichever stage it is in; the result's verdict is the first failing test's
test('verdicts: Wrong Response before Wrong Answer, and a handler exception is Runtime Error', async () => {
  const freed = await judge('wrong/alias-never-freed')
  assert.deepStrictEqual([freed.verdict, freed.stage], ['Wrong Answer', 'behaviour'])
  const noUrl = await judge('wrong/no-url-validation')
  assert.deepStrictEqual([noUrl.verdict, noUrl.stage], ['Wrong Response', 'response'])
  assert.deepStrictEqual(failing(noUrl).map((x) => [x.id, x.case, x.verdict]), [
    ['L-G02', 'POST /links 400 invalid_url', 'Wrong Response'], ['L-S-us-06', undefined, 'Wrong Answer'],
  ])
  assert.deepStrictEqual(noUrl.endpoints, { 'GET /links/{code}': 'passed', 'POST /links': 'failed' })
  // Why the source is shown: the reader sees which value the judge broke to cause the listed error
  assert.strictEqual(failing(noUrl)[0].details.source, 'url breaks its limit')
  const expiry = await judge('wrong/no-expiry-check')
  assert.strictEqual(failing(expiry)[0].details.source, 'set-up of L-S-us-04')
  const crash = await judge('wrong/missing-row-crash')
  assert.deepStrictEqual(failing(crash).map((x) => [x.id, x.verdict]), [['L-G02', 'Runtime Error'], ['L-S-us-02', 'Runtime Error']])
  const d = failing(crash)[1].details
  // Why the reader's own file and line: 21 section 7.4, "the traceback of the reader's own lines"
  assert.strictEqual(d.actual.status, 500)
  assert.strictEqual(d.error.file, 'link_server.py')
  assert.ok(Number.isInteger(d.error.line))
  assert.deepStrictEqual(d.path, ['main.py#1', 'lb#1', 'link_server#1', 'links_db#1'])
})

// Why: 21 section 7.4: a hidden test that fails shows its title only; its inputs, responses and traces never leave
// the judge, because the reader's code could print them back
test('a hidden test that fails shows only its title', async () => {
  const r = await judge('wrong/check-then-insert')
  const [race] = failing(r)
  assert.deepStrictEqual(race, {
    id: 'L-S-us-07', title: SUITE.tests.find((t) => t.id === 'L-S-us-07').title, layer: 'L-S', visibility: 'hidden',
    kind: 'race', stage: 'behaviour', endpoints: ['POST /links', 'GET /links/{code}'], status: 'fail',
    verdict: 'Wrong Answer', summary: race.title,
  })
  // Why Run leaves hidden tests out entirely (D1): only Submit runs them
  const run = await judge('wrong/check-then-insert', { include: 'visible' })
  assert.ok(run.results.every((x) => x.visibility === 'visible'))
  assert.strictEqual(run.verdict, 'Accepted')
})

// Why: L5's replay switches the two creates at every SQL statement; a check-then-insert passes both one-at-a-time
// orders and fails only a switched schedule, which is what the race kind must find. Shown here by running the hidden
// race as if it were visible, so its details can be read.
test('race: the alias race fails only under a switched schedule, with its label', async () => {
  const shown = prepareSuite({ problem: read('problem.yaml'), lld: read('lld/lld.yaml'), visible: read('lld/tests.hidden.yaml') })
  assert.deepStrictEqual(shown.errors, [])
  const suite = { ...shown, problem: read('problem.yaml') }
  const r = await judge('wrong/check-then-insert', { suite, include: 'visible' })
  const race = failing(r).find((x) => x.id === 'L-S-us-07')
  assert.match(race.details.schedule, /^[AB][0-9]+ /)
  assert.strictEqual(race.details.check, 'exactly_one_success')
  assert.match(race.summary, /2 of the 2 requests sent at once got 201; exactly one must/)
  const ok = await judge('correct/sql-unique-catch', { suite, include: 'visible' })
  assert.ok(ok.results.find((x) => x.id === 'L-S-us-07').status === 'pass')
})

// Why: L-G01's rule is the shape of the description: a field renamed in the open's answer fails stage 3 with Wrong
// Response and names the field, while the logic tests that only check status still pass
test('L-G01: a response missing a described field is Wrong Response naming the field', async () => {
  const r = await judge('correct/sql-unique-catch', {
    edit: (f) => ({ ...f, 'link_server.py': f['link_server.py'].replace('return {"code": code, "url": url}', 'return {"short": code, "url": url}') }),
  })
  const [first] = failing(r)
  assert.deepStrictEqual([r.verdict, first.id, first.case], ['Wrong Response', 'L-G01', 'GET /links/{code} example 1'])
  assert.match(first.summary, /check matches_schema: body\.code: required field is missing/)
  // Why extra fields pass (21 section 13 row 12): "short" is extra, only the missing "code" is reported
  assert.doesNotMatch(first.summary, /short/)
})

// Why: 23 section 9 step 3 and rule 3 of section 8: each test starts in a fresh seeded world, so two runs of one design
// give the same results, traces included
test('the same design judged twice gives the same result', async () => {
  const a = await judge('correct/sql-cache-aside', { include: 'visible' })
  const b = await judge('correct/sql-cache-aside', { include: 'visible' })
  assert.deepStrictEqual(a, b)
  // Why traces only for visible tests: the result screen shows the path of each visible request (21 section 7.4)
  const opened = a.results.find((x) => x.id === 'L-S-us-01')
  assert.deepStrictEqual(opened.traces.map((t) => t.response.status_code), [201, 200])
  // Why two copies: requests alternate (L-G03 always on), so the open runs on the other copy than the create
  assert.deepStrictEqual(opened.traces.map((t) => t.hops.find((h) => h.part === 'link_server').copy), [1, 2])
})

// Why: the first failing stage is the verdict, so a design that does not build or wire runs no test
test('build and wiring stop before the tests', async () => {
  const broken = await judge('correct/sql-unique-catch', { edit: (f) => ({ ...f, 'link_server.py': f['link_server.py'] + '\nimport os\n' }) })
  assert.deepStrictEqual([broken.verdict, broken.stage, broken.results], ['Compile Error', 'build', []])
  assert.deepStrictEqual(broken.endpoints, { 'GET /links/{code}': 'not tested', 'POST /links': 'not tested' })
  const unwired = await judgeDesign({
    ...design('correct/sql-unique-catch'), suite: SUITE, runtime: await getPythonRuntime(), latency: LATENCY,
    canvas: { ...design('correct/sql-unique-catch').canvas, arrows: design('correct/sql-unique-catch').canvas.arrows.filter((a) => a.to !== 'links_db') },
  })
  assert.deepStrictEqual([unwired.verdict, unwired.stage, unwired.results.length], ['Wiring Error', 'wiring', 0])
})

// ---- L-G01 and L-G02 made from problem.yaml --------------------------------------------------------------------------

// Why: 23 section 7.1, no generic test is written by hand: the URL shortener's cases come from its endpoints, examples
// and errors, each 400 from a broken field limit and the stateful errors from the visible tests' set-up
test('L-G01 and L-G02: one case per success example and per listed error, from problem.yaml', () => {
  const cases = SUITE.tests.filter((t) => t.layer === 'L-G').map((t) => [t.id, t.case])
  assert.deepStrictEqual(cases, [
    ['L-G01', 'GET /links/{code} example 1'], ['L-G01', 'POST /links example 1'], ['L-G01', 'POST /links example 2'],
    ['L-G02', 'GET /links/{code} 400 invalid_code'], ['L-G02', 'GET /links/{code} 404 not_found'], ['L-G02', 'GET /links/{code} 410 gone'],
    ['L-G02', 'POST /links 400 invalid_url'], ['L-G02', 'POST /links 400 invalid_alias'], ['L-G02', 'POST /links 400 invalid_expiry'],
    ['L-G02', 'POST /links 409 alias_taken'],
  ])
  const byCase = Object.fromEntries(SUITE.tests.filter((t) => t.layer === 'L-G').map((t) => [t.case, t]))
  // Why a create first: the open's example needs a link, and "code" is a field of the create's answer
  const open = byCase['GET /links/{code} example 1'].steps
  assert.deepStrictEqual(open.map((s) => `${s.method} ${s.path}`), ['POST /links', 'GET /links/$p_code'])
  assert.deepStrictEqual(open[0].captures, [{ name: 'p_code', path: ['code'] }])
  assert.strictEqual(byCase['GET /links/{code} 400 invalid_code'].steps[0].path, '/links/-bc123')
  assert.strictEqual(byCase['POST /links 400 invalid_expiry'].steps[0].body.expires_in_days, 0)
  // Why the visible test's set-up for 410: only a create and a clock move make a link expire
  assert.deepStrictEqual(byCase['GET /links/{code} 410 gone'].steps.map((s) => s.type), ['send', 'send', 'advance', 'advance', 'send'])
  assert.ok(SUITE.tests.filter((t) => t.layer === 'L-G').every((t) => t.stage === 'response' && t.visibility === 'visible'))
})

// Why a made-up problem: the engine must hold for any problem, so the same code makes the cases of another API with
// other names (an order's id under another name, a range limit, an error nothing can cause, which is skipped)
test('L-G01 and L-G02 for another problem: names come only from its description', () => {
  const problem = {
    endpoints: [
      {
        method: 'POST', path: '/orders', request: { body: { type: 'object', fields: { items: { type: 'integer', min: 1, max: 20 }, note: { type: 'string', optional: true, enum: ['gift', 'plain'] } } } },
        response: { status: 201, body: { type: 'object', fields: { orderId: { type: 'string' } } } },
        errors: [{ status: 400, code: 'too_many', when: 'items is above 20' }, { status: 400, code: 'bad_note', when: 'the note is not gift or plain' }],
        examples: [{ request: { body: { items: 2, note: 'gift' } }, response: { status: 201, body: { orderId: 'o1' } } }],
      },
      {
        method: 'GET', path: '/orders/{orderId}', request: { path_params: { orderId: { type: 'string' } } },
        response: { status: 200, body: { type: 'object', fields: { orderId: { type: 'string' }, items: { type: 'integer' } } } },
        errors: [{ status: 404, code: 'no_order', when: 'never made' }, { status: 503, code: 'busy', when: 'the kitchen is closed' }],
        examples: [{ name: 'an order', request: { path: { orderId: 'o1' } }, response: { status: 200, body: { orderId: 'o1', items: 2 } } }],
      },
    ],
  }
  const visible = [{ id: 'L-S-ue-01', title: 't', why: 'w', kind: 'example', catches: ['wrong/x'], steps: [{ send: 'GET /orders/nope', expect: { status: 404, body: { error: 'no_order' } } }] }]
  const rows = shapeRows(problem, visible, endpointIndex(problem.endpoints))
  const summary = rows.map(({ row, skip }) => [row.id, row.case, skip || row.steps.map((s) => `${s.send} ${JSON.stringify(s.body || {})}`).join(' | ')])
  assert.deepStrictEqual(summary, [
    ['L-G01', 'POST /orders example 1', 'POST /orders {"items":2,"note":"gift"}'],
    ['L-G01', 'GET /orders/{orderId} example 1', 'POST /orders {"items":2,"note":"gift"} | GET /orders/$p_orderid {}'],
    ['L-G02', 'POST /orders 400 too_many', 'POST /orders {"items":0,"note":"gift"}'],
    ['L-G02', 'POST /orders 400 bad_note', 'POST /orders {"items":2,"note":"xgiftplain"}'],
    ['L-G02', 'GET /orders/{orderId} 404 no_order', 'GET /orders/nope {}'],
    ['L-G02', 'GET /orders/{orderId} 503 busy', 'no request in the description or the visible tests gives this error'],
  ])
  assert.deepStrictEqual(rows[1].row.steps[0].expect, { status: 201, body: { orderId: '$p_orderid' } })
  const suite = prepareSuite({ problem, lld: { tests_version: 3, seed: 7 }, visible })
  assert.deepStrictEqual([suite.errors, suite.seed, suite.testsVersion], [[], 7, 3])
  assert.strictEqual(suite.tests.find((t) => t.case === 'GET /orders/{orderId} 503 busy').skip, 'no request in the description or the visible tests gives this error')
  // Why: a skip in lld.yaml (23 section 8, rule 2) turns every case of that generic id into a skip with its reason
  const skipped = prepareSuite({ problem, lld: { tests_version: 3, seed: 7, generic: { settings: {}, skips: [{ test: 'L-G02', reason: 'the kitchen error cannot be caused' }] } }, visible })
  assert.deepStrictEqual([...new Set(skipped.tests.filter((t) => t.generic === 'L-G02').map((t) => t.skip))], ['skipped for this problem: the kitchen error cannot be caused'])
})

// Why: each broken value breaks one limit and keeps the rest, so only the field under test can explain the error;
// and an error's words must name the field for the judge to know which 400 it is
test('a field limit is broken one way at a time, and an error names its field by whole words', () => {
  assert.strictEqual(breakValue({ type: 'string', pattern: '^[A-Za-z0-9]+$', min_length: 4 }, 'abc123', true), '-bc123')
  assert.strictEqual(breakValue({ type: 'string', min_length: 4 }, 'abcd', false), 'abc')
  assert.strictEqual(breakValue({ type: 'string', max_length: 5 }, 'ab', false), 'abbbbb')
  assert.strictEqual(breakValue({ type: 'integer', min: 1, max: 365 }, 30, false), 0)
  assert.strictEqual(breakValue({ type: 'number', max: 2.5 }, 1, false), 3.5)
  assert.strictEqual(breakValue({ type: 'boolean' }, true, false), null)
  assert.ok(names('the URL does not start with http://', 'url'))
  assert.ok(names('expires_in_days is not a whole number', 'expires_in_days'))
  assert.ok(names('the expires in days is wrong', 'expires_in_days'))
  assert.ok(!names('the curl call failed', 'url'))
})

// Why: 21 section 3.2 and row 12: a missing field or a wrong type fails, an extra field passes, an optional one may be
// left out, and integer means a whole number
test('payload shapes: missing and mistyped fields fail, extra and optional ones pass', () => {
  const shape = { type: 'object', fields: { code: { type: 'string' }, n: { type: 'integer' }, at: { type: 'string', optional: true }, tags: { type: 'list', items: { type: 'string' } } } }
  assert.deepStrictEqual(shapeProblems(shape, { code: 'a', n: 2, tags: ['x'], extra: true }), [])
  assert.deepStrictEqual(shapeProblems(shape, { n: 2.5, at: null, tags: ['x', 3] }), [
    { at: 'body.code', message: 'required field is missing' },
    { at: 'body.n', message: 'expected an integer, got a number' },
    { at: 'body.at', message: 'expected a string, got null' },
    { at: 'body.tags[1]', message: 'expected a string, got an integer' },
  ])
  assert.deepStrictEqual(shapeProblems(shape, []), [{ at: 'body', message: 'expected an object, got a list' }])
})

// ---- the registries ------------------------------------------------------------------------------------------------

// Why: 23 section 9's contracts: the three kinds of 7.2 and every check the problems' test files name exist, and each
// has a parameter schema (checked at load) and a run or check function
test('registries: the three kinds and every check named in any problem\'s test files', () => {
  assert.deepStrictEqual(Object.keys(KINDS), ['example', 'invariant', 'race'])
  for (const k of Object.values(KINDS)) assert.ok(k.paramsSchema && typeof k.run === 'function', k.id)
  for (const c of Object.values(CHECKS)) assert.ok(c.paramsSchema && typeof c.check === 'function', c.id)
  const problems = path.join(__dirname, '../../content/problems2')
  for (const slug of fs.readdirSync(problems)) {
    for (const file of ['tests.visible.yaml', 'tests.hidden.yaml']) {
      const at = path.join(problems, slug, 'lld', file)
      if (!fs.existsSync(at)) continue
      for (const row of YAML.parse(fs.readFileSync(at, 'utf8')) || []) {
        if (!row.check) continue
        const name = typeof row.check === 'string' ? row.check : row.check.name
        assert.ok(CHECKS[name], `${slug}/${file} ${row.id} uses check ${name}, which has no file in judge2/lld/checks/`)
      }
    }
  }
})

// Why: each check's rule on plain responses, pass and fail, with the reason the reader sees
test('checks: each rule passes and fails on plain responses', () => {
  const r = (status, body = {}) => ({ status, body, error: null })
  const run = (name, responses, params) => CHECKS[name].check({ steps: [], atOnce: [], bindings: {}, lastSendIndex: 0, ...responses }, params)
  assert.deepStrictEqual(run('exactly_one_success', { atOnce: [r(201), r(409)] }, { status: 201 }), { pass: true })
  assert.match(run('exactly_one_success', { atOnce: [r(409), r(409)] }, { status: 201 }).reason, /0 of the 2 .* got 201/)
  assert.match(run('exactly_one_success', { atOnce: [r(201), r(200)] }, {}).reason, /2 of the 2 .* got a success/)
  assert.deepStrictEqual(run('at_most_one_success', { atOnce: [r(409), r(409)] }, {}), { pass: true })
  assert.match(run('at_most_one_success', { atOnce: [r(200), r(200)] }, { status: 200 }).reason, /at most one may/)
  assert.deepStrictEqual(run('distinct', { bindings: { a: 'x', b: 'y' } }, { values: ['$a', '$b'] }), { pass: true })
  assert.match(run('distinct', { bindings: { a: 'x', b: 'x' } }, { values: ['$a', '$b'] }).reason, /\$a and \$b are both "x"/)
  assert.match(run('distinct', { bindings: { a: 'x' } }, { values: ['$a', '$b'] }).reason, /\$b was never captured/)
  assert.deepStrictEqual(run('equals', { bindings: { a: { u: 1, v: 2 } } }, { values: ['$a', { v: 2, u: 1 }] }), { pass: true })
  assert.match(run('equals', { bindings: { a: 'x' } }, { values: ['$a', '$$a'] }).reason, /\$a is "x" but \$\$a is "\$a"/)
  assert.deepStrictEqual(run('same_response', { steps: [r(200, { a: 1 }), null, r(200, { a: 1 })] }, { steps: [0, 2] }), { pass: true })
  assert.match(run('same_response', { steps: [r(201, {}), r(409, {})] }, { steps: [0, 1] }).reason, /a retry must give the same answer/)
  const shape = { type: 'object', fields: { code: { type: 'string' } } }
  assert.deepStrictEqual(run('matches_schema', { steps: [r(200, { code: 'a' })] }, { shape, status: 200 }), { pass: true })
  assert.strictEqual(run('matches_schema', { steps: [r(404, { error: 'x' })] }, { shape, status: 200 }).reason, 'status 404, expected 200')
})

// Why: 23 section 9 step 2: a row's parameters are checked when the problem loads, so a bad row fails CI with its id
// and never reaches a reader's run
test('rows are checked at load: unknown checks, bad parameters and what the executor cannot run', () => {
  const problem = read('problem.yaml')
  const base = { title: 't', why: 'w', catches: ['wrong/x'] }
  const create = { send: 'POST /links', body: { url: 'https://a.example' } }
  const rows = [
    { ...base, id: 'L-S-us-91', kind: 'invariant', steps: [create], check: 'no_such_check' },
    { ...base, id: 'L-S-us-92', kind: 'invariant', steps: [create], check: { name: 'distinct', params: { values: ['$a'] } } },
    { ...base, id: 'L-S-us-93', kind: 'invariant', steps: [create], check: { name: 'exactly_one_success' } },
    { ...base, id: 'L-S-us-94', kind: 'race', steps: [{ at_once: [create, create, create] }], check: 'at_most_one_success' },
    { ...base, id: 'L-S-us-95', kind: 'race', steps: [{ at_once: [create, create] }, { at_once: [create, create] }], check: 'at_most_one_success' },
    { ...base, id: 'L-S-us-96', kind: 'example', steps: [create, create], check: { name: 'same_response', params: { steps: [0, 5] } } },
    { ...base, id: 'L-S-us-97', kind: 'race', steps: [create], check: 'at_most_one_success' },
  ]
  const { errors } = prepareSuite({ problem, lld: { tests_version: 1, seed: 1 }, visible: rows })
  assert.deepStrictEqual(errors, [
    'L-S-us-91: no check named "no_such_check" (the checks are exactly_one_success, at_most_one_success, distinct, equals, same_response, matches_schema)',
    'L-S-us-92: distinct params/values: must NOT have fewer than 2 items',
    'L-S-us-93: exactly_one_success counts the requests of an at_once step; this test has none',
    'L-S-us-94: an at_once step sends exactly two requests for now',
    'L-S-us-95: a test has at most one at_once step',
    'L-S-us-96: same_response: step 5 is not a send of this test (steps count from 0)',
    'L-S-us-97: a race test needs an at_once step',
    'L-S-us-97: at_most_one_success counts the requests of an at_once step; this test has none',
  ])
  assert.deepStrictEqual(checkProblems({ name: 'equals', params: { values: [1, 1] } }, { steps: [] }), [])
})

// Why: 21 section 3.2: an expectation lists the fields it cares about; a capture already taken must be equal, one this
// step takes only present; extra fields of the response pass
test('expectations: status first, listed fields only, captures compared', () => {
  const row = normalizeRow({ id: 'x', title: 't', kind: 'example', steps: [{ send: 'POST /links', expect: { status: 201, body: { code: '$code' } } }, { send: 'GET /links/$code', expect: { status: 200, body: { code: '$code', url: 'u' } } }] }, { endpoints: endpointIndex(read('problem.yaml').endpoints) })
  assert.deepStrictEqual(row.steps[0].captures, [{ name: 'code', path: ['code'] }])
  assert.deepStrictEqual(row.steps[1].captures, [])
  const want = row.steps[1].expect
  assert.strictEqual(expectProblem(want, { status: 200, body: { code: 'k3', url: 'u', extra: 1 } }, { code: 'k3' }), null)
  assert.strictEqual(expectProblem(want, { status: 404, body: { error: 'not_found' } }, { code: 'k3' }), 'status 404, expected 200')
  assert.strictEqual(expectProblem(want, { status: 200, body: { code: 'zz', url: 'u' } }, { code: 'k3' }), 'body.code is "zz", expected $code = "k3"')
  assert.strictEqual(expectProblem(want, { status: 200, body: { code: 'k3' } }, { code: 'k3' }), 'body.url is missing')
  assert.strictEqual(expectProblem({ status: 200, body: { v: '$$x' } }, { status: 200, body: { v: '$x' } }, {}), null)
})

// Why: a first failing test decides the verdict, in run order; limits map to their own verdicts (L-G13's)
test('verdict mapping', () => {
  assert.strictEqual(failureVerdict('response', null), 'Wrong Response')
  assert.strictEqual(failureVerdict('behaviour', null), 'Wrong Answer')
  assert.strictEqual(failureVerdict('response', { kind: 'KeyError' }), 'Runtime Error')
  assert.strictEqual(failureVerdict('behaviour', { kind: 'TimeLimitExceeded' }), 'Time Limit Exceeded')
  assert.strictEqual(failureVerdict('behaviour', { kind: 'ResponseTooLarge' }), 'Memory Limit Exceeded')
  assert.deepStrictEqual(resultVerdict([{ status: 'pass' }, { status: 'fail', verdict: 'Wrong Answer', stage: 'behaviour' }, { status: 'fail', verdict: 'Runtime Error', stage: 'behaviour' }]), { verdict: 'Wrong Answer', stage: 'behaviour' })
  assert.deepStrictEqual(resultVerdict([{ status: 'skip' }]), { verdict: 'Accepted', stage: null })
})

// Why: the timeline's idle shortcut (L8): with no consumer on the canvas, a day's advance is one step, not 864,000,
// and the world after it is the same as stepping (the expiry tests rely on the clock, not on the step count)
test('an advance with nothing on the timeline is one step', async () => {
  const runtime = await getPythonRuntime()
  const r = runtime.runInWorld({ seed: 1, files: {}, parts: [], latency: LATENCY, calls: [{ advance_ms: 86_400_000 }] })
  assert.deepStrictEqual([r.ok, r.clock_ms, r.timeline.steps], [true, 86_400_000, 1])
})
