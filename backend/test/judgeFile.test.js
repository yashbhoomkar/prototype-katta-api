// tests: the judge file format (JUDGE.md 8), loading judge files at startup, and GET /problems/:slug/judge.
const { test } = require('node:test')
const assert = require('node:assert')
const fs = require('fs')
const os = require('os')
const path = require('path')
const { validateJudge, publicJudge } = require('../models/Judge')
const { loadJudges } = require('../services/judgeStore')
const { loadArticles } = require('../services/articleStore')
const { loadProblems } = require('../services/problemStore')
const { loadComponents } = require('../services/componentStore')
const createApp = require('../app')
const { judge: fixtureJudge } = require('./fixtures/ordersDesign')

const contentRoot = path.join(__dirname, '..', '..', 'content')
const articleStore = loadArticles(path.join(contentRoot, 'articles'))
const problemStore = loadProblems(path.join(contentRoot, 'problems'), articleStore)
const componentStore = loadComponents(path.join(contentRoot, 'components.json'))
const FILE = 'order-status-updates.json'

// a fresh copy per call, so one test's edit never reaches another
const make = (edit) => {
  const j = fixtureJudge()
  if (edit) edit(j)
  return j
}
const errorsOf = (edit) => validateJudge(make(edit), FILE)
const dirWith = (files) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'katta-judges-'))
  for (const [name, body] of Object.entries(files)) fs.writeFileSync(path.join(dir, name), typeof body === 'string' ? body : JSON.stringify(body))
  return dir
}

// Intent: the committed fixture is what every other judge test builds on, so it must itself be a clean judge file
test('the fixture judge file validates with no errors', () => {
  assert.deepStrictEqual(validateJudge(fixtureJudge(), FILE), [])
})

// Intent: every rule of the format is a way for a bad judge file to reach readers; each failing field must be named by its path so the author can find it
// Intent: the fault that makes a part fail is written as an object, and the three ways to name the part are all fine
test('a fail fault is accepted for $cache, $store and a named part, with and without calls', () => {
  const errors = errorsOf((j) => {
    for (const fail of ['$cache', '$store', 'orders_db']) j.correctness[0].steps.push({ fault: { fail, with: 'timeout', calls: 3 } }, { fault: { fail, with: 'error' } })
  })
  assert.deepStrictEqual(errors, [])
})

// Intent: a mistake in a judge file must stop the server at load (JUDGE.md 8), and every error must start with the file and name the field, so the content author finds it at once.
test('a bad judge file is refused, and each error starts with the file and names the field', () => {
  const cases = {
    'format must be 1': [(j) => { j.format = 2 }, /^order-status-updates\.json: format must be 1/],
    'slug must be a slug': [(j) => { j.slug = 'Bad Slug' }, /: slug must match/],
    'language must be python': [(j) => { j.language = 'ruby' }, /: language must be "python"/],
    '_why that is not an object of text': [(j) => { j._why = { peak: 5 } }, /: _why must be an object of non-empty strings/],
    'an unknown top-level field': [(j) => { j.nope = 1 }, /: nope is not a known field/],
    'a type field that is not a string': [(j) => { j.types.Order = { bad: 1 } }, /: types\.Order\.bad must be a string/],
    'a client without a title': [(j) => { j.clients = ['Bad Id'] }, /: clients\[0\] must be/],
    'no functions': [(j) => { j.functions = [] }, /: functions must be a non-empty array/],
    'shares that do not add up': [(j) => { j.functions[0].share = 0.9 }, /: functions shares must add up to 1/],
    'a negative share': [(j) => { j.functions[0].share = -1 }, /: functions\[0\]\.share /],
    'a return type that is not declared': [(j) => { j.functions[0].returns = 'Nope' }, /: functions\[0\]\.returns names the type Nope/],
    'a parameter that is not "name: type"': [(j) => { j.functions[0].params = [['x', 'Nope']] }, /: functions\[0\]\.params\[0\] /],
    'two functions with one name': [(j) => { j.functions[1].name = j.functions[0].name }, /: functions\[1\]\.name .* is used twice/],
    'a function for a client that does not exist': [(j) => { j.functions[0].client = 'zzz' }, /: functions\[0\]\.client must be one of the clients/],
    'a missing cap': [(j) => { delete j.caps.shards }, /: caps\.shards must be a positive integer/],
    'a zero cap': [(j) => { j.caps.nodes = 0 }, /: caps\.nodes /],
    'a mock that does not exist': [(j) => { j.externals[0].mock = 'nope' }, /: externals\[0\]\.mock must be a mock that exists/],
    'no service template': [(j) => { delete j.templates.service }, /: templates\.service is required/],
    'a template for a file kind that does not exist': [(j) => { j.templates.weird = 'x' }, /: templates\.weird is not a file kind/],
    'no correctness tests': [(j) => { j.correctness = [] }, /: correctness must be a non-empty array/],
    'a step that is not one step': [(j) => { j.correctness[0].steps[0] = { bogus: 1 } }, /: correctness\[0\]\.steps\[0\] must be exactly one step/],
    'a call to a function that does not exist': [(j) => { j.correctness[0].steps[0].call = 'nope' }, /: correctness\[0\]\.steps\[0\] calls "nope"/],
    'a reference to a result that was never remembered': [(j) => { j.correctness[0].steps.push({ expect: { id: '$ghost.id' } }) }, /\.expect refers to \$ghost\.id/],
    'the wrong number of arguments': [(j) => { j.correctness[0].steps[0].args = [] }, /: correctness\[0\]\.steps\[0\]\.args must have 4 arguments/],
    'a scale test of a kind that does not exist': [(j) => { j.scale[0].kind = 'bogus' }, /: scale\[0\]\.kind must be one of load, stress, failure/],
    // step 3: the numbers a scale test may ask for, so that none is beyond what the stress search can tell apart (JUDGE.md 5.5, 8.3.1)
    'a load test above 100 x the peak': [(j) => { j.scale[0].scale = 101 }, /: scale\[0\]\.scale must be a positive number of at most 100/],
    'a failure test with no traffic': [(j) => { j.scale.find((t) => t.kind === 'failure').scale = 0 }, /\.scale must be a positive number of at most 100/],
    'a headroom above 100 x': [(j) => { j.scale.find((t) => t.kind === 'stress').minHeadroom = 101 }, /\.minHeadroom must be a number from 1 to 100/],
    'more than 12 scale tests': [(j) => { for (let i = 0; i < 12; i++) j.scale.push({ id: `extra-${i}`, kind: 'load', scale: 1 }) }, /: scale has \d+ tests, at most 12 are allowed/],
    'maxInstances below instances': [(j) => { j.caps.maxInstances = j.caps.instances - 1 }, /: caps\.maxInstances must be at least caps\.instances/],
    'a fail fault that is not "error" or "timeout"': [(j) => { j.correctness[0].steps.push({ fault: { fail: '$cache', with: 'slow' } }) }, /\.fault\.with must be "error" or "timeout"/],
    'a fail fault with a part that is not a name': [(j) => { j.correctness[0].steps.push({ fault: { fail: 'Link Cache', with: 'error' } }) }, /\.fault\.fail must be "\$cache", "\$store" or the name/],
    'a fail fault with no calls': [(j) => { j.correctness[0].steps.push({ fault: { fail: '$store', with: 'error', calls: 0 } }) }, /\.fault\.calls must be a positive integer/],
    'a fail fault with a field it does not know': [(j) => { j.correctness[0].steps.push({ fault: { fail: '$store', with: 'error', times: 2 } }) }, /\.fault\.times is not a known field/],
    'two tests with one id': [(j) => { j.correctness[1].id = j.correctness[0].id }, /: correctness\[1\]\.id .* is used twice/],
  }
  for (const [what, [edit, pattern]] of Object.entries(cases)) {
    const errors = errorsOf(edit)
    assert.ok(errors.length > 0, `${what}: no error`)
    assert.ok(errors.every((e) => e.startsWith(`${FILE}: `)), `${what}: an error without the file name`)
    assert.ok(errors.some((e) => pattern.test(e)), `${what}: ${JSON.stringify(errors)}`)
  }
  // anything that is not an object cannot be read field by field
  assert.deepStrictEqual(validateJudge(null, FILE), [`${FILE}: must be a JSON object`])
  assert.deepStrictEqual(validateJudge([], FILE), [`${FILE}: must be a JSON object`])
})

// Intent: the runner remembers a result only when the call succeeded, so `$name` of a call that the next step expects to fail would be an unknown
// reference at run time; it is refused at load with a message that says why (a name given again by a call that succeeded is still fine)
test('a result of a call that is expected to fail cannot be used with $name', () => {
  // the fixture's first call is remembered as o1 and later steps use $o1; turning its next step into an error expectation makes those uses unknown
  const failing = (j) => { j.correctness[0].steps.splice(1, 0, { expect: { error: 'payment_failed' } }) }
  const errors = errorsOf(failing)
  assert.ok(errors.some((e) => /\.args refers to \$o1\.id, but the call remembered as o1 is expected to fail/.test(e)), JSON.stringify(errors))
  assert.ok(errors.some((e) => /\.expect refers to \$o1\.id, but the call remembered as o1 is expected to fail/.test(e)), JSON.stringify(errors))
  // an earlier successful call with the same name keeps the name usable (the runner keeps the earlier value)
  const again = errorsOf((j) => {
    failing(j)
    j.correctness[0].steps.unshift({ ...j.correctness[0].steps[0], as: 'o1' })
  })
  assert.ok(!again.some((e) => /expected to fail/.test(e)), JSON.stringify(again))
})

// Intent: a contract function no visible test calls successfully is a function the reader can never see working, which JUDGE.md 8.1 forbids
test('a function that no visible test calls successfully is refused', () => {
  const errors = errorsOf((j) => {
    for (const t of j.correctness) t.steps = t.steps.filter((s) => s.call !== 'get_menu' && s.expect_query !== 'get_menu')
  })
  assert.ok(errors.some((e) => /get_menu/.test(e)), JSON.stringify(errors))
  // a call that only ever ends in a UserError does not count as a success
  const onlyFailing = errorsOf((j) => {
    j.correctness = j.correctness.filter((t) => t.hidden)
  })
  assert.ok(onlyFailing.length > 0)
})

// Intent: the public form is what every reader downloads, so hidden tests must be reduced to id and title and the expected values of visible ones kept
test('the public judge hides everything about a hidden test except its id, title and group', () => {
  const pub = publicJudge(fixtureJudge())
  assert.deepStrictEqual(pub.tests.hidden.map((t) => Object.keys(t).sort()), pub.tests.hidden.map(() => ['group', 'id', 'title']))
  assert.ok(pub.tests.hidden.length >= 1)
  assert.ok(pub.tests.visible.some((t) => Array.isArray(t.steps)), 'visible correctness tests keep their steps')
  // the hidden steps and the scale thresholds stay on the server
  const text = JSON.stringify(pub)
  // the steps of a hidden correctness test (its customer id is only used there) are nowhere in the public file
  assert.ok(!text.includes('"c9"'))
  assert.ok(!('correctness' in pub) && !('scale' in pub))
})

// Intent: a judge file's `_why` notes say why a hidden test exists, so they must never reach a reader through the public file
test('the public judge does not carry the _why notes', () => {
  const j = fixtureJudge()
  j._why = { 'orders-stay-apart': 'guards a design that mixes two customers up' }
  assert.deepStrictEqual(validateJudge(j, FILE), [])
  assert.ok(!JSON.stringify(publicJudge(j)).includes('mixes two customers up'))
})

// Intent: a bad judge file must stop startup naming the path and the field, like the other content, so a deploy never serves a half-checked judge
test('loadJudges loads a good directory and stops on a bad file, naming the file and the field', () => {
  const good = dirWith({ [FILE]: fixtureJudge() })
  const store = loadJudges(good, problemStore)
  assert.ok(store.bySlug.has('order-status-updates'))
  const bad = dirWith({ [FILE]: make((j) => { j.caps.shards = 0 }) })
  assert.throws(() => loadJudges(bad, problemStore), /Judge load failed:\n- order-status-updates\.json: caps\.shards must be a positive integer/)
  const broken = dirWith({ [FILE]: '{ not json' })
  assert.throws(() => loadJudges(broken, problemStore), /order-status-updates\.json: invalid JSON/)
  assert.throws(() => loadJudges(path.join(os.tmpdir(), 'katta-no-such-judges'), problemStore), /content directory not found/)
  // an empty directory is valid: not every problem has a judge
  assert.strictEqual(loadJudges(dirWith({}), problemStore).list.length, 0)
})

// Intent: a judge for a slug that is not a problem could never be reached, so it is a wiring mistake that stops startup
test('a judge file for a slug that is not a problem stops startup', () => {
  const dir = dirWith({ 'no-such-problem.json': make((j) => { j.slug = 'no-such-problem' }) })
  assert.throws(() => loadJudges(dir, problemStore), /no-such-problem\.json: there is no problem called "no-such-problem"/)
})

// Intent: the file name is the slug, like problems, or two files could claim one problem
test('a judge file whose slug differs from its file name stops startup', () => {
  const dir = dirWith({ 'restaurant-search.json': fixtureJudge() })
  assert.throws(() => loadJudges(dir, problemStore), /must equal the file name/)
})

const start = async (judgeStore) => {
  const app = createApp({ store: articleStore, problemStore, componentStore, judgeStore, quiet: true, sessionSecret: 'test-secret', googleClientId: 'x', clientOrigin: 'http://localhost:5173' })
  const server = await new Promise((resolve) => { const s = app.listen(0, () => resolve(s)) })
  return { server, url: `http://127.0.0.1:${server.address().port}/v1` }
}

// Intent: the route is public (no sign-in), cacheable with an ETag, and shows hidden tests as id and title only
test('GET /problems/:slug/judge serves the public judge with an ETag and 304', async () => {
  const { server, url } = await start(loadJudges(dirWith({ [FILE]: fixtureJudge() }), problemStore))
  try {
    const res = await fetch(`${url}/problems/order-status-updates/judge`)
    assert.strictEqual(res.status, 200)
    const etag = res.headers.get('etag')
    assert.ok(etag)
    assert.match(res.headers.get('cache-control'), /public/)
    const body = await res.json()
    assert.deepStrictEqual(body, { judge: publicJudge(fixtureJudge()) })
    assert.ok(body.judge.tests.hidden.every((t) => Object.keys(t).sort().join() === 'group,id,title'))
    const again = await fetch(`${url}/problems/order-status-updates/judge`, { headers: { 'If-None-Match': etag } })
    assert.strictEqual(again.status, 304)
  } finally { server.close() }
})

// Intent: an unknown problem and a problem with no judge look the same to a reader, and both are the JSON 404 other problem routes give
test('GET /problems/:slug/judge is 404 for an unknown problem and for a problem with no judge, and for an app with no judges', async () => {
  const { server, url } = await start(loadJudges(dirWith({ [FILE]: fixtureJudge() }), problemStore))
  const bare = await start(undefined)
  try {
    for (const [base, slug] of [[url, 'no-such-problem'], [url, 'restaurant-search'], [bare.url, 'order-status-updates']]) {
      const res = await fetch(`${base}/problems/${slug}/judge`)
      assert.strictEqual(res.status, 404)
      assert.deepStrictEqual(await res.json(), { error: 'Problem not found' })
    }
  } finally { server.close(); bare.server.close() }
})
