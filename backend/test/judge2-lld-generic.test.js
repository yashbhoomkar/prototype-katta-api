// The generic tests L-G01 to L-G13 as code (plan phase L9): the list, the per-problem numbers and skips, the
// transformers, faults, sequences, limits and what a hidden result shows. The calibration designs are judged in
// judge2-lld-generic-correct.test.js and judge2-lld-generic-witness.test.js.
// Why apart: these are quick (a few worlds); judging every design takes about a minute, so those files run beside it.
const test = require('node:test')
const assert = require('node:assert')
const fs = require('fs')
const path = require('path')
const YAML = require('yaml')

const { getPythonRuntime, loadLatencyTable } = require('./judge2LldKit')
const { design } = require('./judge2LldDesignKit')
const { loadSuite, prepareSuite } = require('../judge2/lld/runner/suite')
const { judgeDesign } = require('../judge2/lld/runner/runner')
const { checkProblemFiles } = require('../judge2/lld/load/problemFiles')
const { GENERIC, genericProblems, settingsFor } = require('../judge2/lld/load/genericTests')
const { TRANSFORMERS } = require('../judge2/lld/transformers')
const { FAULTS, resolveFaults } = require('../judge2/lld/faults')
const { pythonSteps } = require('../judge2/lld/tests/steps')

const LATENCY = loadLatencyTable()
const SUITE = loadSuite('url-shortener')
const FILES = checkProblemFiles('url-shortener')
const MODEL = fs.readFileSync(path.join(__dirname, '../../content/problems2/url-shortener/lld/model.py'), 'utf8')
const rows = (id) => SUITE.tests.filter((t) => t.id === id && t.runs)

// Why one helper: several tests judge one design against a few tests of the suite
async function judge(name, tests, extra = {}) {
  return judgeDesign({ ...design(name), suite: { ...SUITE, tests, ...extra }, runtime: await getPythonRuntime(), latency: LATENCY, include: 'all' })
}
// Why: a hand-made test, to reach one fault or limit directly
const own = (steps, more = {}) => ({
  id: 'T', title: 'a test', why: 'why', kind: 'example', layer: 'L-G', visibility: 'visible', stage: 'behaviour', endpoints: [],
  atOnceIndex: null, check: null, steps, python: pythonSteps(steps), ...more,
})
const send = (method, p, status, body) => ({ type: 'send', method, path: p, ...(body ? { body } : {}), expect: { status }, expectAny: null, captures: [] })
const CREATE = (alias) => send('POST', '/links', 201, { url: 'https://ubereats.example/a', alias })

// Why: the list is section 7.1, L-G15 as one entry per sub-test (a to l), L-G16 next to L-G11, the other hidden-input
// test, and L-G17 (S33 F1) after it, and each entry is complete
test('generic.yaml lists L-G01 to L-G17, each with its way of being made', () => {
  const ids = Array.from({ length: 14 }, (_, i) => `L-G${String(i + 1).padStart(2, '0')}`)
  assert.deepStrictEqual(GENERIC.map((g) => g.id), [...ids.slice(0, 11), 'L-G16', 'L-G17', ...ids.slice(11), ...[...'abcdefghijkl'].map((c) => `L-G15${c}`)])
  for (const g of GENERIC) {
    for (const field of ['title', 'why', 'shown', 'verdict', 'defaults']) assert.ok(g[field], `${g.id}.${field}`)
    assert.strictEqual([g.transformer, g.kind, g.from_description, g.always_on].filter(Boolean).length, 1, g.id)
    if (g.transformer) assert.ok(TRANSFORMERS[g.transformer], g.id)
    // Why: a test without a wrong solution that fails it does not catch anything (23 section 8, rule 1). Why not for a
    // row that only notes by default: no wrong design can fail it without a problem's own setting; its witness is in
    // judge2-lld-old-reads.test.js, with that setting made there
    if (g.defaults.own_writes !== false) assert.ok(FILES.lld.generic.catches[g.id].length, `${g.id} has no witness`)
  }
  // Why the two numbers are compared: generic.yaml repeats the sandbox's limits, and they must not drift apart
  const limits = fs.readFileSync(path.join(__dirname, '../judge2/lld/runtime/katta/sandbox/limits.py'), 'utf8')
  const d = settingsFor(null, 'L-G13')
  assert.match(limits, /MAX_STATEMENTS_PER_REQUEST = 200_000/)
  assert.deepStrictEqual([d.statements_per_request, d.memory_mb, d.response_bytes], [200000, 64, 1048576])
})

// Why: a number or skip that does nothing would look like it works (23 section 8, rule 2)
test('a problem setting is checked against the defaults, and merged over them', () => {
  const messages = (generic) => genericProblems(generic).map((p) => p.message)
  assert.deepStrictEqual(messages({ settings: { 'L-G11': { reason: 'long enough reason', sequences: 5 } }, skips: [] }), [])
  assert.match(messages({ settings: { 'L-G11': { sequences: 5 } } })[0], /a setting needs a reason/)
  assert.match(messages({ settings: { 'L-G11': { reason: 'long enough reason', sequence: 5 } } })[0], /L-G11 has no number sequence/)
  assert.match(messages({ settings: { 'L-G11': { reason: 'long enough reason', sequences: 'five' } } })[0], /sequences must be like the default 20/)
  assert.match(messages({ settings: { 'L-G03': { copies: 1 } } })[0], /always on/)
  assert.match(messages({ skips: [{ test: 'L-G13', reason: 'long enough reason' }] })[0], /cannot be skipped/)
  assert.strictEqual(settingsFor({ generic: { settings: { 'L-G11': { reason: 'r', sequences: 5 } } } }, 'L-G11').sequences, 5)
  const suite = prepareSuite({ ...FILES, lld: { ...FILES.lld, generic: { skips: [{ test: 'L-G09', reason: 'the cache is required here' }] } }, model: MODEL })
  assert.deepStrictEqual(suite.tests.filter((t) => t.id === 'L-G09').map((t) => [t.skip, t.runs]), [['skipped for this problem: the cache is required here', []]])
})

// Why: one visible test is transformed by many transformers, so none may change it
test('transformers are pure and keep the source', () => {
  const visible = SUITE.tests.filter((t) => t.layer === 'L-S' && t.visibility === 'visible')
  for (const t of Object.values(TRANSFORMERS)) {
    for (const source of visible.filter((s) => t.appliesTo(s, FILES.problem))) {
      const before = JSON.stringify(source)
      const made = [].concat(t.transform(source, { problem: FILES.problem, settings: settingsFor(null, GENERIC.find((g) => g.transformer === t.id).id) }))
      // Why: a transformer may say it cannot be made from this test ({ skip })
        .filter((m) => !m.skip)
      assert.strictEqual(JSON.stringify(source), before, t.id)
      for (const m of made) {
        assert.strictEqual(m.source, source.id, t.id)
        assert.notDeepStrictEqual(m.python, source.python, `${t.id} changed nothing`)
      }
    }
  }
})

// Why: the generic rows are made from the description and the visible tests only, and the same way every time
test('the suite has the generic rows, the same each time, with one visible race pair', () => {
  const made = SUITE.tests.filter((t) => t.runs)
  assert.deepStrictEqual(made.map((t) => [t.id, t.visibility]), [
    ['L-G04', 'visible'], ['L-G05', 'visible'], ['L-G06', 'visible'], ['L-G07', 'visible'], ['L-G08', 'hidden'],
    ['L-G09', 'hidden'], ['L-G10', 'visible'], ['L-G10', 'hidden'], ['L-G11', 'hidden'], ['L-G16', 'hidden'], ['L-G17', 'visible'], ['L-G12', 'hidden'], ['L-G14', 'visible'],
    // Why these four hidden: section 7.1 names them
    ...[...'abcdefghijkl'].map((c) => [`L-G15${c}`, 'chjk'.includes(c) ? 'hidden' : 'visible']),
  ])
  assert.strictEqual(rows('L-G10')[0].runs.length, 1)
  assert.strictEqual(rows('L-G11')[0].runs.length, 20)
  assert.deepStrictEqual(prepareSuite({ ...FILES, model: MODEL }).tests, SUITE.tests)
  // Why: in the browser there is no model.py, so the sequences are for Submit (23 section 2)
  const browser = prepareSuite(FILES).tests.filter((t) => t.id === 'L-G11')
  assert.deepStrictEqual(browser.map((t) => [t.skip, t.runs.length]), [['checked on Submit', 0]])
})

// Why: a fault names part kinds, never names, so it fits any drawing
test('faults turn into the actions of the design under test', () => {
  const parts = [{ name: 'a', kind: 'server' }, { name: 'b', kind: 'sql-database' }, { name: 'c', kind: 'cache' }, { name: 'q', kind: 'queue' }]
  assert.deepStrictEqual(FAULTS.fail_next.applyToWorld({ parts }, {}), [{ part: 'b', action: 'fail_next', args: { on: true } }])
  assert.deepStrictEqual(FAULTS.kill.applyToWorld({ parts }, { kinds: ['server'], copy: 1 }), [{ part: 'a', action: 'kill', args: { copy: 1 } }])
  assert.deepStrictEqual(resolveFaults([{ fault: 'flush', params: { kinds: ['cache'] } }, { fault: 'deliver_twice' }], parts),
    [{ actions: [{ part: 'c', action: 'flush' }] }, { actions: [{ part: 'q', action: 'deliver_twice' }] }])
  assert.deepStrictEqual(FAULTS.restart.applyToWorld({ parts }), [{ part: 'a', action: 'restart' }])
})

// Why: L-G08 needs exactly one refused call: the request after it must work
test('fail_next refuses the next store call once', async () => {
  const fault = { type: 'fault', fault: 'fail_next' }
  const r = await judge('correct/sql-unique-catch', [own([fault, { ...CREATE('once1'), expect: { status: 503 } }, CREATE('once1')])])
  assert.deepStrictEqual(r.results.map((x) => [x.status, x.details]), [['pass', undefined]])
})

// Why: L-G13 holds in every test, and a problem may set its own numbers
test('limits: a request over them fails any test, and lld.yaml can change them', async () => {
  const create = own([send('POST', '/links', 201, { url: 'https://ubereats.example/a', expires_in_days: 30 })])
  const slow = await judge('wrong/slow-expiry', [create])
  assert.deepStrictEqual(slow.results.map((x) => [x.status, x.verdict, x.limit]), [['fail', 'Time Limit Exceeded', 'L-G13']])
  const low = await judge('correct/sql-unique-catch', [own([send('GET', '/links/nothing1', 404)])], { limits: { statements_per_request: 1, memory_mb: 64, response_bytes: 1048576 } })
  assert.deepStrictEqual(low.results.map((x) => [x.status, x.verdict]), [['fail', 'Time Limit Exceeded']])
})

// Why: a queue and a worker made every 100 ms of an "advance: 1d" a step, minutes per test (timeline.py)
test('a long advance with a queue and a worker is quick, and the message is still delivered', { timeout: 30_000 }, async () => {
  const steps = [
    send('POST', '/links', 201, { url: 'https://ubereats.example/a', alias: 'long1', expires_in_days: 2 }),
    { type: 'advance', ms: 30 * 86_400_000 }, send('GET', '/links/long1', 410),
  ]
  const r = await judge('correct/sql-queue-expiry', [own(steps)])
  assert.deepStrictEqual(r.results.map((x) => [x.status, x.details]), [['pass', undefined]])
})

// Why: a topic or a schedule on the canvas made every step of a long advance run, even with nothing due (timeline.py)
test('a long advance with a topic and its workers is quick, and the message is still delivered', { timeout: 30_000 }, async () => {
  const steps = [
    send('POST', '/links', 201, { url: 'https://ubereats.example/a', alias: 'long1', expires_in_days: 2 }), send('GET', '/links/long1', 200),
    { type: 'advance', ms: 30 * 86_400_000 }, send('GET', '/links/long1', 410),
  ]
  const r = await judge('correct/gcp-run-spanner-pubsub', [own(steps)])
  assert.deepStrictEqual(r.results.map((x) => [x.status, x.details]), [['pass', undefined]])
})

// Why: a hidden test's steps, values and log never leave the server (21 section 7.4)
test('a failing hidden generic test shows its title only', async () => {
  for (const [name, id] of [['wrong/write-error-as-success', 'L-G08'], ['wrong/cache-outage-crashes', 'L-G09'], ['wrong/no-expiry-limit', 'L-G11']]) {
    const [got] = (await judge(name, rows(id))).results
    assert.strictEqual(got.status, 'fail', id)
    assert.strictEqual(got.summary, got.title, id)
    assert.deepStrictEqual(Object.keys(got).filter((k) => ['details', 'traces', 'case', 'steps', 'runs'].includes(k)), [], id)
  }
})

// Why: a visible generic failure names the visible test it was made from, with that test's own step numbers
test('a failing visible generic test names its source test and step', async () => {
  const [got] = (await judge('wrong/expiry-in-memory', rows('L-G04'))).results
  assert.deepStrictEqual([got.status, got.details.source, got.details.step], ['fail', 'L-S-us-04', 4])
})

// Why: every setting and skip has a reason, and a witness must be a real folder
test('lld.yaml: a setting without a reason, or a witness that is not there, is refused', (t) => {
  const os = require('os')
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'lld-generic-'))
  t.after(() => fs.rmSync(tmp, { recursive: true, force: true }))
  fs.cpSync(path.join(__dirname, '../../content/problems2/url-shortener'), path.join(tmp, 'url-shortener'), { recursive: true })
  const at = path.join(tmp, 'url-shortener/lld/lld.yaml')
  const lld = YAML.parse(fs.readFileSync(at, 'utf8'))
  delete lld.generic.settings['L-G11'].reason
  lld.generic.catches['L-G04'] = ['wrong/nobody']
  fs.writeFileSync(at, YAML.stringify(lld))
  const messages = checkProblemFiles('url-shortener', { root: tmp }).errors.map((e) => e.message).join('\n')
  assert.match(messages, /reason/)
  assert.match(messages, /wrong\/nobody is not a folder of designs\/wrong/)
})
