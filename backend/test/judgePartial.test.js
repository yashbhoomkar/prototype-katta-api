// Tests of partial runs (JUDGE.md 5.8): a Run of an lld judge still runs the tests of the endpoints that are written, and says which are not.
// They run real Python because whether a body is empty is read from the ast, and which tests can run depends on it.
const test = require('node:test')
const assert = require('node:assert/strict')
const { getHost } = require('./judgeKit')
const { judgeDesign } = require('../judge/core/judge')
const { judgeFile, url, SERVER_REDIRECT, SERVER_LINKS, SERVER_LINKS_NO_CACHE, STUB_REDIRECT, STUB_LINKS } = require('./endpointKit')

// one design through judgeDesign as the lld phase; `canvas` changes the canvas, `edit` the judge file (fresh copies every time)
const go = async (changes = {}, { mode = 'run', phase = 'lld', canvas, edit } = {}) => {
  // `phase: null` is a call that names none (a default parameter would turn `undefined` back into 'lld')
  const j = judgeFile()
  if (edit) edit(j)
  const c = url.canvas()
  if (canvas) canvas(c)
  return judgeDesign(await getHost(), { judge: j, canvas: c, files: url.files(changes), mode, phase: phase === null ? undefined : phase, lookup: url.lookup })
}
// each endpoint as 'state passed/total', one string to compare
const states = (r) => Object.fromEntries(r.endpoints.map((e) => [e.name, `${e.state} ${e.passed}/${e.total}`]))
// the tests a partial run left out, sorted so the order of the file does not matter
const skippedIds = (r) => r.results.filter((t) => t.status === 'skipped').map((t) => t.id).sort()

// Intent: only the create endpoint is written; the one test that needs nothing else runs and passes, the rest wait, and the scale stage does not run
test('only create_link written: Incomplete, the tests that call only it ran, the others are skipped', async () => {
  const r = await go({ 'redirect_service.py': STUB_REDIRECT, 'link_service.py': SERVER_LINKS })
  assert.equal(r.verdict, 'Incomplete', r.message)
  assert.equal(r.phase, 'lld')
  assert.equal(r.stage, 'run')
  assert.match(r.message, /^not finished: GET \/links\/\{code\} is not written yet; the 1 of 8 tests/)
  assert.equal(r.passed, 1)
  assert.equal(r.total, 8)
  assert.deepEqual(skippedIds(r), ['create-then-open', 'custom-alias', 'expired-alias-can-be-taken-again', 'invalid-url-is-refused', 'link-expires', 'open-while-the-cache-times-out', 'unknown-code-is-not-found'])
  assert.equal(r.scale, undefined)
  assert.deepEqual(states(r), { open_link: 'not_written 0/7', create_link: 'passed 1/7' })
  assert.deepEqual(r.endpoints[0], { name: 'open_link', method: 'GET', path: '/links/{code}', state: 'not_written', passed: 0, total: 7 })
})

// Intent: the other side; a stub with `pass` and one with only a docstring are both "not written"
test('only open_link written: Incomplete, and a `pass` body is not written either', async () => {
  const r = await go({ 'redirect_service.py': SERVER_REDIRECT, 'link_service.py': STUB_LINKS })
  assert.equal(r.verdict, 'Incomplete', r.message)
  assert.deepEqual(states(r), { open_link: 'passed 1/7', create_link: 'not_written 0/7' })
  assert.deepEqual(skippedIds(r), ['alias-taken-is-refused', 'create-then-open', 'custom-alias', 'expired-alias-can-be-taken-again', 'invalid-url-is-refused', 'link-expires', 'open-while-the-cache-times-out'])
})

// Intent: nothing written; no test can run, and a part nobody uses (the table, the cache) is not an error, because no written code uses it
test('both empty: Incomplete with nothing run, and unused parts do not block', async () => {
  const r = await go({ 'redirect_service.py': STUB_REDIRECT, 'link_service.py': STUB_LINKS, 'links_db.py': 'from katta import Table, key\n', 'link_cache.py': null })
  assert.equal(r.verdict, 'Incomplete', r.message)
  assert.equal(r.passed, 0)
  assert.equal(skippedIds(r).length, 8)
  assert.deepEqual(states(r), { open_link: 'not_written 0/7', create_link: 'not_written 0/7' })
  assert.match(r.message, /^not finished: GET \/links\/\{code\}, POST \/links are not written yet; no test could run yet$/)
})

// Intent: a file nothing is written in yet does not exist, and neither does the part's file; the written endpoint still runs
test('a missing file of a part that no written code uses does not block', async () => {
  const r = await go({ 'redirect_service.py': null, 'link_cache.py': null, 'link_service.py': SERVER_LINKS_NO_CACHE })
  assert.equal(r.verdict, 'Incomplete', r.message)
  assert.deepEqual(states(r), { open_link: 'not_written 0/7', create_link: 'passed 1/7' })
})

// Intent: a part that written code uses is still needed; the error names it as it always did
test('a missing file of a part that written code uses is still a Compile Error', async () => {
  const r = await go({ 'redirect_service.py': STUB_REDIRECT, 'link_service.py': SERVER_LINKS, 'links_db.py': 'from katta import Table, key\n' })
  assert.equal(r.verdict, 'Compile Error', r.message)
  assert.equal(r.errors[0].code, 'schema_shape')
  assert.equal(r.endpoints.find((e) => e.name === 'create_link').state, 'not_tested')
})

// Intent: real mistakes in written code still stop the run: a syntax error, and a call with no arrow
test('real Compile and Wiring errors of written code still stop the run', async () => {
  let r = await go({ 'redirect_service.py': STUB_REDIRECT, 'link_service.py': SERVER_LINKS + '\n\ndef broken(:\n' })
  assert.equal(r.verdict, 'Compile Error')
  r = await go({ 'redirect_service.py': SERVER_REDIRECT, 'link_service.py': STUB_LINKS }, { canvas: (c) => { c.edges = c.edges.filter((e) => !(e.to === 'lc')) } })
  assert.equal(r.verdict, 'Wiring Error', r.message)
  assert.equal(r.errors[0].code, 'wiring_arrow')
})

// Intent: a written endpoint that fails is the verdict, as today, with the other endpoint still not written
test('a written endpoint that fails is the verdict while the other is empty', async () => {
  const r = await go({ 'redirect_service.py': STUB_REDIRECT, 'link_service.py': SERVER_LINKS.replace('HTTPException(409, "alias_taken")', 'HTTPException(409, "taken")') })
  assert.equal(r.verdict, 'Wrong Answer', r.message)
  assert.equal(r.failed.id, 'alias-taken-is-refused')
  assert.deepEqual(states(r), { open_link: 'not_written 0/7', create_link: 'failed 0/7' })
})

// Intent: the complete design is judged as before, and its endpoints are all passed
test('a complete design is Accepted on Run and every endpoint has passed all its tests', async () => {
  const r = await go({ 'redirect_service.py': SERVER_REDIRECT, 'link_service.py': SERVER_LINKS })
  assert.equal(r.verdict, 'Accepted', r.message)
  assert.deepEqual(states(r), { open_link: 'passed 7/7', create_link: 'passed 7/7' })
})

// Intent: Submit judges the whole design; an endpoint with no body is a Compile Error with a message that says why
test('Submit: an empty body is a Compile Error, and the endpoint is not written', async () => {
  const r = await go({ 'redirect_service.py': STUB_REDIRECT, 'link_service.py': SERVER_LINKS }, { mode: 'submit' })
  assert.equal(r.verdict, 'Compile Error')
  assert.equal(r.errors[0].code, 'contract_empty')
  assert.equal(r.errors[0].file, 'redirect_service.py')
  assert.match(r.message, /^GET \/links\/\{code\} \(open_link\) has no code yet: fetch_target in redirect_service\.py has only a docstring, pass or \.\.\. in its body$/)
  assert.equal(states(r).open_link, 'not_written 0/7')
  const missing = await go({ 'redirect_service.py': null, 'link_service.py': SERVER_LINKS }, { mode: 'submit' })
  assert.equal(missing.verdict, 'Compile Error')
})

// Intent: JUDGE.md 7.2, the page learns nothing of the hidden tests: Run and Submit, with or without hidden tests, give the same endpoints
test('hidden tests do not change the endpoints', async () => {
  const files = { 'redirect_service.py': SERVER_REDIRECT, 'link_service.py': SERVER_LINKS }
  const run = await go(files)
  const submit = await go(files, { mode: 'submit' })
  const without = await go(files, { mode: 'submit', edit: (j) => { j.correctness = j.correctness.filter((t) => t.hidden !== true) } })
  assert.equal(submit.verdict, 'Accepted', submit.message)
  assert.deepEqual(submit.endpoints, run.endpoints)
  assert.deepEqual(without.endpoints, run.endpoints)
  assert.equal(submit.endpoints.every((e) => e.total === 7), true)
})

// Intent: a problem without routes, and a call that names no phase, behave exactly as before: no endpoints, no Incomplete
test('no endpoints for a problem without http, or when no phase is named', async () => {
  const plain = await go({ 'redirect_service.py': STUB_REDIRECT, 'link_service.py': STUB_LINKS }, { edit: (j) => j.functions.forEach((f) => delete f.http) })
  assert.equal('endpoints' in plain, false)
  assert.notEqual(plain.verdict, 'Incomplete')
  const noPhase = await go({ 'redirect_service.py': STUB_REDIRECT, 'link_service.py': SERVER_LINKS }, { phase: null })
  assert.equal('endpoints' in noPhase, false)
  assert.notEqual(noPhase.verdict, 'Incomplete')
})
