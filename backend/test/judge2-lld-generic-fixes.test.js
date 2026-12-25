// The findings of the L9 code review, one test each: each of these failed before its fix.
// Why its own file: they use hand-made tests and a small made-up problem, not the URL shortener's calibration.
const test = require('node:test')
const assert = require('node:assert')
const fs = require('fs')
const os = require('os')
const path = require('path')
const YAML = require('yaml')

const { getPythonRuntime, loadLatencyTable } = require('./judge2LldKit')
const { design } = require('./judge2LldDesignKit')
const { loadSuite, prepareSuite } = require('../judge2/lld/runner/suite')
const { judgeDesign } = require('../judge2/lld/runner/runner')
const { checkProblemFiles } = require('../judge2/lld/load/problemFiles')
const { genericProblems, settingsFor } = require('../judge2/lld/load/genericTests')
const { TRANSFORMERS } = require('../judge2/lld/transformers')
const { isSend, sourceSteps, faultStep, tolerate, withSteps } = require('../judge2/lld/transformers/common')
const { endpointIndex } = require('../judge2/lld/contract/shapes')
const { normalizeRow, eventOf } = require('../judge2/lld/tests/steps')
const { getCheck } = require('../judge2/lld/checks')

const LATENCY = loadLatencyTable()
const FILES = checkProblemFiles('url-shortener')
const SHORTENER = loadSuite('url-shortener')

// A hand-made visible test of the URL shortener. Why through normalizeRow: captures and checks as the loader makes them
const visible = (steps, check) => normalizeRow(
  { id: 'L-S-us-90', title: 'hand made', why: 'why', kind: check ? 'invariant' : 'example', steps, ...(check ? { check } : {}) },
  { visibility: 'visible', layer: 'L-S', stage: 'behaviour', endpoints: endpointIndex(FILES.problem.endpoints) })

// The runs one transformer makes of it, without the ones it says it cannot make
const runsOf = (id, generic, source) => [].concat(TRANSFORMERS[id].transform(source, { problem: FILES.problem, settings: settingsFor(null, generic) })).filter((r) => !r.skip)

// One run per request, with the store failing at that request only and 503 tolerated there.
// Why made here: L-G08 is a test kind now (fault_sweep), and no transformer refuses one single store call any more
const storeFaultRuns = (source) => sourceSteps(source).flatMap((s, i, all) => (!isSend(s) ? [] : [withSteps(source, [
  ...all.slice(0, i), faultStep('fail_next'), tolerate(s, [503]), faultStep('fail_next', { on: false }), ...all.slice(i + 1),
])]))

// Judges a design against generic runs; returns the failures. Why one row: it is how tests/generic.js hands them over
async function failures(name, id, runs) {
  const row = { id, title: id, why: 'why', kind: 'example', layer: 'L-G', visibility: 'visible', stage: 'behaviour', endpoints: [], runs }
  const r = await judgeDesign({ ...design(name), suite: { ...SHORTENER, tests: [row] }, runtime: await getPythonRuntime(), latency: LATENCY, include: 'all' })
  return r.results.filter((x) => x.status === 'fail').map((x) => x.summary)
}

const create = (alias, more = {}, expect = { status: 201 }) => ({ send: 'POST /links', body: { url: 'https://ubereats.example/a', alias, ...more }, expect })
const open = (alias, expect) => ({ send: `GET /links/${alias}`, expect })
const OPEN_OK = { status: 200, body: { url: 'https://ubereats.example/a' } }

// Why: a read answered 503 under a fault was judged by the test's check, and its captures were then "never captured"
test('1: a tolerated answer to a read is not judged by the check, and a capture ends the run', async () => {
  const captured = visible([create('tolr1'), open('tolr1', { status: 200, body: { url: '$u' } }), open('tolr1', { status: 200, body: { url: '$u' } })])
  const checked = visible([create('tolr2'), open('tolr2', OPEN_OK), open('tolr2', OPEN_OK)], { same_response: { steps: [1, 2] } })
  for (const source of [captured, checked]) {
    assert.deepStrictEqual(await failures('correct/sql-unique-catch', 'L-G08', storeFaultRuns(source)), [])
  }
})

// Why: a made name with a space or a "/" was put into the path as it was
const SHELVES = {
  slug: 'made-up-shelves',
  endpoints: [
    {
      method: 'PUT', path: '/shelves/{shelf_id}',
      request: {
        path_params: { shelf_id: { type: 'string' } },
        body: { type: 'object', fields: {
          name: { type: 'string' },
          tags: { type: 'list', items: { type: 'string', max_length: 20 }, min_items: 1 },
          box: { type: 'object', fields: { size: { type: 'integer', min: 1 }, note: { type: 'string', optional: true } } },
          crates: { type: 'list', items: { type: 'object', fields: { size: { type: 'integer', min: 1 } } } },
        } },
      },
      response: { status: 200, body: { type: 'object', fields: { shelf_id: { type: 'string' } } } },
      examples: [{ request: { path: { shelf_id: 's1' }, body: { name: 'Top shelf/left', tags: ['dry goods'], box: { size: 2 } } } }],
    },
    {
      method: 'GET', path: '/shelves/{shelf_id}',
      request: { path_params: { shelf_id: { type: 'string' } } },
      response: { status: 200, body: { type: 'object', fields: {} } },
    },
    {
      method: 'GET', path: '/shelves',
      request: { query: { tag: { type: 'string', max_length: 20 }, limit: { type: 'integer', min: 1, max: 50, optional: true } } },
      response: { status: 200, body: { type: 'object', fields: {} } },
      examples: [{ request: { query: { tag: 'dry goods' } } }],
    },
  ],
}
const LLD = { tests_version: 1, problem_version: 1, seed: 3, generic: { skips: [] } }
const sequences = (problem) => prepareSuite({ problem, lld: LLD, model: 'class Model:\n    pass\n' })
const sendsOf = (suite) => suite.tests.filter((t) => t.id === 'L-G11').flatMap((t) => t.runs).flatMap((r) => r.steps).filter((s) => s.type === 'send')

test('2: every generated path value is URL-encoded', () => {
  const paths = sendsOf(sequences(SHELVES)).map((s) => s.path)
  assert.ok(paths.some((p) => p.includes('%20') || p.includes('%2F')), 'no written name was used in a path')
  for (const p of paths) assert.match(p, /^\/shelves(\/(\$s_shelf_id_\d+|[A-Za-z0-9_.~!'()*%-]+))?$/)
})

// Why: a wait put into a test moved a later request past an expiry, so a correct design failed
test('3: an inserted wait is taken from the next clock move', async () => {
  // Opens 20 s before the expiry: the 30 s wait of L-G12 would pass it
  const near = visible([create('edge1', { expires_in_days: 1 }), { advance: '86380s' }, open('edge1', OPEN_OK), { advance: '1m' }, open('edge1', { status: 410 })])
  const runs = runsOf('server_dies', 'L-G12', near)
  assert.strictEqual(runs.length, 2)
  assert.deepStrictEqual(await failures('correct/sql-unique-catch', 'L-G12', runs), [])
  // Opens 500 ms before the expiry: the 1 s wait of L-G07 would pass it
  const closer = visible([create('edge2', { expires_in_days: 1 }), { advance: '86399500ms' }, open('edge2', OPEN_OK), { advance: '1m' }, open('edge2', { status: 410 })])
  assert.deepStrictEqual(await failures('correct/sql-queue-expiry', 'L-G07', runsOf('duplicate_message', 'L-G07', closer)), [])
})

test('3: without enough clock move left, the transformer does not apply and says why', () => {
  const tight = visible([create('edge3', { expires_in_days: 1 }), { advance: '500ms' }, open('edge3', OPEN_OK)])
  const settings = settingsFor(null, 'L-G07')
  assert.match(TRANSFORMERS.duplicate_message.transform(tight, { problem: FILES.problem, settings }).skip, /past its time/)
  // Why one run left for L-G12: the run without a wait still applies
  assert.strictEqual(runsOf('server_dies', 'L-G12', tight).length, 1)
  // A test that never moves the clock does not depend on it
  assert.strictEqual(runsOf('server_dies', 'L-G12', visible([create('edge4'), open('edge4', OPEN_OK)])).length, 2)
})

// Why (#216): the problem's quote ends after a time; here a link that ends after a day. The wait lands after the first
// request, the link is made after the wait, so a move shortened by 30 s left it too young to have ended
test('3: a wait is not taken back past a request made after it', async () => {
  const later = visible([open('nothing', { status: 404 }), create('quote1', { expires_in_days: 1 }), { advance: '86399s' }, open('quote1', OPEN_OK), { advance: '2s' }, open('quote1', { status: 410 })])
  const runs = runsOf('server_dies', 'L-G12', later)
  // the recovery run waits right before the move instead, so no age changes and a correct design passes
  assert.strictEqual(runs.length, 2)
  assert.deepStrictEqual(runs[1].steps.filter((s) => s.type === 'advance').map((s) => s.ms), [30000, 86369000, 2000])
  assert.strictEqual(runs[1].steps.findIndex((s) => s.type === 'fault'), 2)
  assert.deepStrictEqual(await failures('correct/sql-unique-catch', 'L-G12', runs), [])
  // L-G07 leaves out the waits it cannot take back and keeps the one right before a move
  const [doubled] = runsOf('duplicate_message', 'L-G07', visible([create('quote2'), create('quote3'), { advance: '2s' }, open('quote2', OPEN_OK)]))
  assert.deepStrictEqual(doubled.steps.filter((s) => s.type === 'advance').map((s) => s.ms), [1000, 1000])
})

// Why: query strings were never generated, and the model never saw the ones sent
test('4: query strings are generated and reach the behaviour model', async () => {
  const searches = sendsOf(sequences(SHELVES)).filter((s) => s.method === 'GET' && s.path === '/shelves')
  assert.ok(searches.length && searches.every((s) => s.query && typeof s.query.tag === 'string'))
  assert.ok(searches.some((s) => s.query.tag === 'dry goods'))
  const model = 'class Model:\n    def copy(self):\n        return self\n\n    def observe(self, method, path, body, sent_ms, done_ms, response, query=None):\n        return None if (query or {}).get("tag") == "a" else "asked %r" % (query,)\n'
  const runtime = await getPythonRuntime()
  const trace = { start_ms: 0, end_ms: 1, response: { status_code: 200, body: {} } }
  const event = (tag) => eventOf({ method: 'GET', path: '/shelves', query: { tag } }, trace)
  assert.deepStrictEqual(getCheck('matches_model').check({ events: [event('a')] }, {}, { runtime, model }), { pass: true })
  // Why two groups that differ in the query only: the memo must not give one the other's answer
  const out = runtime.judgeModel({ model, history: [], groups: [{ race: [event('a')], after: [] }, { race: [event('b')], after: [] }] })
  assert.deepStrictEqual([out.groups[0], /'b'/.test(out.groups[1])], [null, true])
})

// Why: list and object fields got no value, so a required one made every request malformed
test('5: list and object fields get values from the shapes and examples', () => {
  const suite = sequences(SHELVES)
  assert.deepStrictEqual(suite.errors, [])
  const bodies = sendsOf(suite).filter((s) => s.method === 'PUT').map((s) => s.body)
  const whole = bodies.filter((b) => Array.isArray(b.tags) && b.tags.length >= 1 && b.box && Number.isInteger(b.box.size) && Array.isArray(b.crates))
  assert.ok(whole.length > bodies.length / 2, `${whole.length} of ${bodies.length}`)
  assert.ok(bodies.some((b) => (b.crates || []).some((c) => Number.isInteger(c.size))))
})

test('5: a required field with no possible value stops the problem from loading', () => {
  const problem = JSON.parse(JSON.stringify(SHELVES))
  problem.endpoints[0].request.body.fields.barcode = { type: 'string', pattern: '^[0-9]{12}$' }
  assert.match(sequences(problem).errors.join('\n'), /no valid value can be made for the required body field barcode/)
})

// Why: an id that is no generic test, or a skipped one, counted its designs as caught
test('6: catches under an unknown or skipped generic test are refused and catch nothing', (t) => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'lld-catches-'))
  t.after(() => fs.rmSync(tmp, { recursive: true, force: true }))
  fs.cpSync(path.join(__dirname, '../../content/problems2/url-shortener'), path.join(tmp, 'url-shortener'), { recursive: true })
  const at = path.join(tmp, 'url-shortener/lld/lld.yaml')
  const lld = YAML.parse(fs.readFileSync(at, 'utf8'))
  lld.generic.skips = [{ test: 'L-G09', reason: 'no cache may be needed here' }]
  lld.generic.catches['L-G15'] = ['wrong/no-expiry-limit']
  delete lld.generic.catches['L-G11']
  fs.writeFileSync(at, YAML.stringify(lld))
  const messages = checkProblemFiles('url-shortener', { root: tmp }).errors.map((e) => `${e.file}: ${e.message}`).join('\n')
  assert.match(messages, /L-G15 is not a generic test/)
  assert.match(messages, /L-G09 is skipped for this problem/)
  for (const name of ['no-expiry-limit', 'cache-outage-crashes']) assert.match(messages, new RegExp(`wrong/${name}/: no active test catches`))
})

// Why: a bad element in a list of numbers or durations was an exception, not a message with file and line
test('7: a bad element of a setting is reported with its line, and nothing throws', (t) => {
  const bad = { settings: { 'L-G11': { reason: 'long enough reason', advances: ['61s', '1 day'] }, 'L-G12': { reason: 'long enough reason', fault_statuses: [502, '503'] } } }
  assert.deepStrictEqual(genericProblems(bad).map((p) => p.keys.join('.')), ['settings.L-G11.advances.1', 'settings.L-G12.fault_statuses.1'])
  assert.deepStrictEqual(settingsFor({ generic: bad }, 'L-G11').advances, ['61s', '1d'])
  const suite = prepareSuite({ ...FILES, lld: { ...FILES.lld, generic: bad }, model: 'class Model:\n    pass\n' })
  assert.match(suite.errors.join('\n'), /"1 day" is not a whole number and a unit/)
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'lld-advances-'))
  t.after(() => fs.rmSync(tmp, { recursive: true, force: true }))
  fs.cpSync(path.join(__dirname, '../../content/problems2/url-shortener'), path.join(tmp, 'url-shortener'), { recursive: true })
  const at = path.join(tmp, 'url-shortener/lld/lld.yaml')
  const text = fs.readFileSync(at, 'utf8').replace('advances: ["61s", "1d"]', 'advances: ["61s", "soon"]')
  fs.writeFileSync(at, text)
  const [error] = checkProblemFiles('url-shortener', { root: tmp }).errors
  assert.deepStrictEqual([error.line, /"soon" is not a whole number/.test(error.message)], [text.split('\n').findIndex((l) => l.includes('"soon"')) + 1, true])
})

// Why: a capture used in a query is as unbound as one in a body or path, and a race sent without it proves nothing
test('a race pair whose query uses a capture the set-up does not make is not built', () => {
  const { getKind } = require('../judge2/lld/tests')
  const send = (query) => ({ type: 'send', method: 'POST', path: '/links', body: { url: 'https://ubereats.example/a' }, query, expect: { status: 201 }, expectAny: null, captures: [], endpoint: 'POST /links' })
  const made = (query) => getKind('race').generate({ visible: [{ id: 't', atOnceIndex: null, steps: [send(query)] }], settings: { max_pairs: 4, visible_pairs: 1, max_single: 1, max_double: 1 } }).flatMap((g) => g.runs)
  assert.strictEqual(made({ after: 'x' }).length, 1)
  assert.strictEqual(made({ after: '$later' }).length, 0)
})

// Why: without a listed 400 or 422 the answer to a value outside an enum depends on the order of the checks (issue 230)
const trips = (errors) => {
  const state = { type: 'string', enum: ['asked', 'done'], max_length: 8 }
  return {
    slug: 'made-up-trips',
    endpoints: [
      {
        method: 'POST', path: '/trips/{kind}', errors,
        request: { path_params: { kind: { type: 'string', enum: ['car', 'bike'] } }, body: { type: 'object', fields: { event: state, by: { type: 'string', max_length: 8 } } } },
        response: { status: 201, body: { type: 'object', fields: {} } },
        // Why an example outside the enum: an example of another error may carry one
        examples: [{ request: { path: { kind: 'boat' }, body: { event: 'asked', by: 'd1' } } }],
      },
      {
        method: 'GET', path: '/trips', errors,
        request: { query: { state } },
        response: { status: 200, body: { type: 'object', fields: {} } },
      },
    ],
  }
}
const enumSends = (errors) => {
  const sends = sendsOf(sequences(trips(errors)))
  const posts = sends.filter((s) => s.method === 'POST')
  return {
    kinds: posts.map((s) => s.path.split('/')[2]),
    events: posts.map((s) => s.body.event),
    states: sends.filter((s) => s.method === 'GET').map((s) => s.query.state),
    by: posts.map((s) => s.body.by),
  }
}
const outside = (values, allowed) => values.filter((v) => !allowed.includes(v))

test('L-G11: a value outside an enum is not sent when no 400 or 422 is listed', () => {
  const made = enumSends([{ status: 404, code: 'not_found' }])
  assert.deepStrictEqual(outside(made.kinds, ['car', 'bike']), [])
  assert.deepStrictEqual(outside(made.events, ['asked', 'done']), [])
  assert.deepStrictEqual(outside(made.states, ['asked', 'done']), [])
  // Why: an empty pool must not leave a field without a value, and a length break elsewhere is still sent
  assert.ok([...made.events, ...made.states].every((v) => typeof v === 'string'))
  assert.ok(made.by.some((v) => v && v.length > 8), 'no length break was sent')
})

test('L-G11: a value outside an enum is still sent when a 400 or 422 is listed', () => {
  for (const status of [400, 422]) {
    const made = enumSends([{ status, code: 'bad_request' }])
    assert.ok(outside(made.kinds, ['car', 'bike']).length, `${status}: path`)
    assert.ok(outside(made.events, ['asked', 'done']).length, `${status}: body`)
    assert.ok(outside(made.states, ['asked', 'done']).length, `${status}: query`)
  }
})
