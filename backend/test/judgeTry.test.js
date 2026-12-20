// Tests of "Try an endpoint" (JUDGE.md 5.9): a session of requests, clock moves and faults replayed in a fresh world, shown to the reader and never a verdict.
// They run real Python because what a request does is only known by running the reader's code in the engine Run uses.
const test = require('node:test')
const assert = require('node:assert/strict')
const { getHost } = require('./judgeKit')
const { tryEndpoints } = require('../judge/core')
const { judgeFile, url, SERVER_REDIRECT, SERVER_LINKS, LINKS_NO_CACHE, STUB_REDIRECT } = require('./endpointKit')

// a session over the reference written as a server, with some files changed; `edit` changes the canvas
const session = async (steps, changes = {}, { options, edit } = {}) => {
  const canvas = url.canvas()
  if (edit) edit(canvas)
  return tryEndpoints(await getHost(), { judge: judgeFile(), canvas, files: url.files({ 'redirect_service.py': SERVER_REDIRECT, 'link_service.py': SERVER_LINKS, ...changes }), lookup: url.lookup, steps, options })
}
// a create_link request with working arguments; `extra` replaces one of them
const create = (extra = {}) => ({ request: { endpoint: 'create_link', args: { url: 'https://example.com/a', alias: 'promo', expires_in_s: 0, idempotency_key: 'k1', ...extra } } })
// an open_link request for a code
const open = (code = 'promo') => ({ request: { endpoint: 'open_link', args: { code } } })

// Intent: the basic story of a short link, with the route and the counts a reader needs to see where the time went
test('create a link, then open it: the answers, the routes and the counts', async () => {
  const r = await session([create(), open(), open()])
  assert.equal(r.ok, true)
  const [made, first, second] = r.steps
  assert.deepEqual([made.type, made.method, made.path, made.status], ['request', 'POST', '/links', 200])
  assert.deepEqual(made.body, { code: 'promo', url: 'https://example.com/a' })
  assert.deepEqual(made.problems, [])
  assert.equal(made.error, null)
  assert.equal(made.route[0], 'marketing')
  assert.equal(made.route[1], 'lb')
  assert.match(made.route[2], /^m[12]$/)
  assert.equal(made.route.at(-1), 'db')
  assert.ok(made.writes >= 1)
  assert.deepEqual([first.method, first.path, first.status], ['GET', '/links/promo', 200])
  assert.deepEqual(first.body, { code: 'promo', url: 'https://example.com/a' })
  assert.deepEqual(first.route.slice(0, 2), ['phone', 'lb'])
  assert.ok(first.route.includes('lc') && first.route.includes('db'))
  assert.deepEqual([first.cacheMisses, first.cacheHits, first.reads], [1, 0, 1])
  assert.deepEqual([second.cacheMisses, second.cacheHits, second.reads], [0, 1, 0])
  assert.equal(second.route.includes('db'), false)
  assert.equal(new Set(first.route).size, first.route.length, 'no part twice')
})

// Intent: the copies of a server take turns, as in the tests, and the route shows the one that answered
test('copies of a service take turns', async () => {
  const r = await session([create({ alias: 'a' }), create({ alias: 'b', idempotency_key: 'k2' }), create({ alias: 'c', idempotency_key: 'k3' })])
  assert.deepEqual(r.steps.map((s) => s.route[2]), ['m1', 'm2', 'm1'])
})

// Intent: the clock moves the world forward, and the contract's status for the error code is the answer
test('advance past the expiry: the link is gone (410, the problem\'s status)', async () => {
  const r = await session([create({ expires_in_s: 60 }), open(), { advance: '2h' }, open()])
  assert.equal(r.steps[1].status, 200)
  assert.deepEqual(r.steps[2], { type: 'advance', advance: '2h', ok: true, fires: 0 })
  const gone = r.steps[3]
  assert.equal(gone.status, 410)
  assert.deepEqual(gone.body, { error: 'gone', message: 'gone' })
  assert.deepEqual(gone.error, { type: 'HTTPException', code: 'gone', message: 'gone' })
  assert.deepEqual(gone.problems, [])
})

// Intent: the cache is a copy, so emptying it costs a read and loses nothing; a restart loses only what a service kept in memory
test('flush the caches and restart the services: the link still opens', async () => {
  const r = await session([create(), open(), { fault: 'flush_caches' }, open(), { restart: true }, open()])
  assert.deepEqual(r.steps[2], { type: 'fault', fault: 'flush_caches', ok: true })
  assert.equal(r.steps[3].status, 200)
  assert.deepEqual([r.steps[3].cacheMisses, r.steps[3].reads], [1, 1])
  assert.deepEqual(r.steps[4], { type: 'restart', ok: true })
  assert.equal(r.steps[5].status, 200)
})

// Intent: the same steps always give the same answers, because the whole session is replayed in a fresh world
test('the same steps give the same answers, and a longer session repeats the earlier ones', async () => {
  const steps = [create(), open(), { advance: '10m' }, open()]
  const a = await session(steps)
  const b = await session(steps)
  assert.deepEqual(a, b)
  const longer = await session([...steps, open('nope')])
  assert.deepEqual(longer.steps.slice(0, 4), a.steps)
  assert.equal(longer.steps[4].status, 404)
})

// Intent: as FastAPI does, a wrong or missing field is a 422 that names it, and the code does not run
test('a wrong or missing argument is a 422 naming the field, without running the code', async () => {
  const r = await session([create({ url: 42 }), { request: { endpoint: 'create_link', args: { url: 'https://a.example' } } }, open('promo')])
  const wrong = r.steps[0]
  assert.equal(wrong.status, 422)
  assert.deepEqual(wrong.problems, ['url: expected str, got a number'])
  assert.deepEqual([wrong.error.type, wrong.route, wrong.writes], ['RequestValidationError', [], 0])
  assert.equal(r.steps[1].status, 422)
  assert.match(r.steps[1].error.message, /alias: field required; expires_in_s: field required; idempotency_key: field required/)
  assert.equal(r.steps[2].status, 404, 'the 422 request wrote nothing')
})

// Intent: an endpoint with no body is not an error of the session; a request to it says so and the written one works
test('a request to an endpoint that is not written is a 501, and the written endpoint works', async () => {
  const r = await session([open(), create()], { 'redirect_service.py': STUB_REDIRECT })
  assert.equal(r.ok, true)
  assert.equal(r.steps[0].status, 501)
  assert.deepEqual(r.steps[0].problems, ['not written yet'])
  assert.equal(r.steps[0].path, '/links/promo')
  assert.equal(r.steps[1].status, 200)
  const missing = await session([open()], { 'redirect_service.py': null, 'link_cache.py': null, 'link_service.py': LINKS_NO_CACHE })
  assert.equal(missing.steps[0].status, 501)
})

// Intent: a crash is a 500 with where it happened, and the next request is still served
test('a crash is a 500 with its type, file and line, and later steps still run', async () => {
  const boom = SERVER_LINKS.replace('def make_short_link(idempotency_key, expires_in_s, alias, url):\n', 'def make_short_link(idempotency_key, expires_in_s, alias, url):\n    if alias == "boom":\n        return 1 / 0\n')
  const r = await session([create({ alias: 'boom' }), create({ alias: 'fine', idempotency_key: 'k2' }), open('fine')], { 'link_service.py': boom })
  const [crashed, fine, opened] = r.steps
  assert.equal(crashed.status, 500)
  assert.equal(crashed.error.type, 'ZeroDivisionError')
  assert.equal(crashed.error.file, 'link_service.py')
  assert.ok(Number.isInteger(crashed.error.line))
  assert.match(crashed.problems[0], /^ZeroDivisionError: /)
  assert.deepEqual([fine.status, opened.status], [200, 200])
})

// Intent: a wrong answer is still shown, with the problem beside it; so is an error status that is not the problem's
test('a missing response field and a wrong error status are problems shown beside the answer', async () => {
  const thin = SERVER_LINKS.replace('    return {"code": code, "url": url}', '    return {"code": code}')
  let r = await session([create()], { 'link_service.py': thin })
  assert.equal(r.steps[0].status, 200)
  assert.deepEqual(r.steps[0].body, { code: 'promo' })
  assert.deepEqual(r.steps[0].problems, ['create_link must return Link: Link is missing the field url'])
  const off = SERVER_LINKS.replace('HTTPException(409, "alias_taken")', 'HTTPException(400, "alias_taken")')
  r = await session([create(), create({ idempotency_key: 'k2' })], { 'link_service.py': off })
  assert.equal(r.steps[1].status, 400)
  assert.deepEqual(r.steps[1].problems, ['answered "alias_taken" with status 400, but the problem lists 409 for it'])
})

// Intent: a UserError has no status of its own, so the problem's status for its code is used, else 400; plain functions are tried the same way
test('a UserError answers with the problem\'s status for its code', async () => {
  const r = await session([open('nope'), create(), create({ idempotency_key: 'k2' })], { 'redirect_service.py': url.SOURCES['redirect_service.py'], 'link_service.py': url.SOURCES['link_service.py'] })
  assert.deepEqual([r.steps[0].status, r.steps[0].error.type], [404, 'UserError'])
  assert.equal(r.steps[2].status, 409)
  assert.deepEqual(r.steps[2].problems, [])
})

// Intent: the limits cover the whole session; the step that hits one says so and the rest are skipped
test('an endless loop hits the line limit: that step says so and the rest are skipped', async () => {
  const spin = SERVER_LINKS.replace('def make_short_link(idempotency_key, expires_in_s, alias, url):\n', 'def make_short_link(idempotency_key, expires_in_s, alias, url):\n    while True:\n        pass\n')
  const r = await session([open(), create(), open(), { advance: '1h' }], { 'link_service.py': spin }, { options: { linesPerScenario: 5000 } })
  assert.equal(r.steps[0].status, 404)
  assert.equal(r.steps[1].status, 500)
  assert.equal(r.steps[1].error.type, 'TimeLimitExceeded')
  assert.equal(r.steps[1].error.limit, 'scenario')
  assert.match(r.steps[1].error.message, /^ran more than 5000 lines/)
  assert.deepEqual(r.steps.slice(2).map((s) => [s.type, s.skipped]), [['request', true], ['advance', true]])
})

// Intent: errors that stop everything are the same ones Run reports, with the same shapes
test('a Compile Error or a Wiring Error is returned as the stage and its errors', async () => {
  let r = await session([open()], { 'link_service.py': SERVER_LINKS + '\n\ndef broken(:\n' })
  assert.equal(r.ok, false)
  assert.equal(r.stage, 'compile')
  assert.equal(r.errors[0].code, 'compile')
  r = await session([open()], {}, { edit: (c) => { c.edges = c.edges.filter((e) => e.to !== 'lc') } })
  assert.equal(r.ok, false)
  assert.equal(r.stage, 'wiring')
  assert.equal(r.errors[0].code, 'wiring_arrow')
})

// Intent: a bad list of steps is a bug of the page, not something to answer; a bad time is the reader's typo, shown on its step
test('more than 50 steps or a malformed step throws; a bad duration is told on its step', async () => {
  await assert.rejects(session(Array.from({ length: 51 }, () => open())), /at most 50/)
  await assert.rejects(session([{ fault: 'burn' }]), /step 1/)
  await assert.rejects(session([{ request: { endpoint: 'open_link' }, advance: '1h' }]), /exactly one/)
  const r = await session([{ advance: '2 hours' }, open()])
  assert.equal(r.steps[0].ok, false)
  assert.match(r.steps[0].error.message, /is not a time/)
  assert.equal(r.steps[1].status, 404)
  const unknown = await session([{ request: { endpoint: 'nope' } }])
  assert.equal(unknown.steps[0].status, 404)
})
