// Submit for LLD on the server: sign-in, the gate, the one-at-a-time and rate limits, polling, the stored result, the
// Solved mark, restarts, a busy or failing runner and account deletion. The runner is a stand-in here (the real one is
// judge2-lld-submit-job.test.js); the database is the in-memory MongoDB of helpers.js.
const { test, before, beforeEach } = require('node:test')
const assert = require('node:assert/strict')
const { useDatabase, serveApp, signIn, call } = require('./helpers')
const { createLldSubmit } = require('../judge2/lld/submit')
const { LldSubmission, LldPassed } = require('../judge2/lld/submit/model')
const repo = require('../judge2/lld/submit/repo')
const gates = require('../gates/hldPassed')
const { SLUG, PROBLEM, design, bodyOf, result } = require('./judge2LldSubmitKit')

const servers = useDatabase()
before(async () => { await Promise.all([LldSubmission.init(), LldPassed.init(), gates.HldPassed.init()]) })
beforeEach(async () => { await Promise.all([LldSubmission.deleteMany({}), LldPassed.deleteMany({}), gates.HldPassed.deleteMany({})]) })

const DESIGN = design('correct/sql-unique-catch')
const BODY = bodyOf(DESIGN)
const URL = `/problems/${SLUG}/lld/submissions`
const done = (raw) => async (socket, request) => ({ status: 'done', attempt: request.attempt, result: raw })

// one app with its own queue; `answer` is the stand-in runner and `seen` what it was sent
const makeApp = async ({ answer = done(result()), limit, ...options } = {}) => {
  const clock = { t: Date.UTC(2026, 11, 22, 12, 0, 0) }
  const seen = []
  const runner = (socket, request, opts) => { seen.push(request); return answer(socket, request, opts) }
  const lldSubmit = createLldSubmit({ instances: ['sock-1'], now: () => clock.t, limit, runner, log: () => {}, busyRetryMs: 5, failedRetryMs: 5, ...options })
  const url = await serveApp(servers, { lldSubmit })
  return { url, clock, seen, queue: lldSubmit.queue }
}
// the record a passed Submit for HLD writes, for this reader's drawing
const passHld = async (url, cookie, canvas = DESIGN.canvas) => {
  const me = await (await fetch(`${url}/v1/auth/me`, { headers: { Cookie: cookie } })).json()
  const userId = (await require('../models/User').findOne({ email: me.user?.email ?? me.email }, { _id: 1 }).lean())._id
  await gates.recordPassed({ userId, problem: SLUG, drawingHash: gates.hashDrawing(canvas), testsVersion: 3, passedAt: new Date() })
  return userId
}
const submit = (url, cookie, body = BODY, more = {}) => call(url, 'POST', URL, { cookie, body, ...more })
const read = async (url, cookie, route) => (await call(url, 'GET', `${URL}/${route}`, { cookie })).json()
const settle = async (queue) => { await queue.kick(); await queue.idle() }
// waits until the row is done, however many retries it takes. Why the clock moves: a slot cools down by the app's clock
const finished = async (queue, id, clock) => {
  for (let i = 0; i < 200; i++) {
    if (clock) clock.t += 10
    await settle(queue)
    const row = await LldSubmission.findById(id).lean()
    if (row && row.status === 'done') return row
    await new Promise((r) => setTimeout(r, 10))
  }
  throw new Error('not finished')
}

// Intent: 21 section 11: sign-in, our own origin, a known problem
test('signed out, another origin and an unknown problem are refused', async () => {
  const { url } = await makeApp()
  assert.equal((await submit(url, null)).status, 401)
  const cookie = await signIn(url)
  assert.equal((await submit(url, cookie, BODY, { origin: 'https://evil.example' })).status, 403)
  for (const slug of ['nope', '..%2F..%2Fetc', 'order-status-updates']) {
    assert.equal((await call(url, 'POST', `/problems/${slug}/lld/submissions`, { cookie, body: BODY })).status, 404, slug)
  }
  assert.equal(await LldSubmission.countDocuments(), 0)
})

// Intent: D3: only a drawing that passed Submit for HLD is judged, and the gate comes before the files are looked at
test('the gate: no HLD pass, or another drawing, is refused before judging', async () => {
  const { url, seen } = await makeApp()
  const cookie = await signIn(url)
  let res = await submit(url, cookie, { ...BODY, files: 'junk' })
  assert.equal(res.status, 409)
  assert.equal((await res.json()).reason, 'no_record')
  await passHld(url, cookie)
  const changed = structuredClone(DESIGN.canvas)
  changed.parts.find((p) => p.id === 'link_server').sizes.copies = 9
  res = await submit(url, cookie, { ...BODY, drawing: changed })
  assert.deepEqual([res.status, (await res.json()).reason], [409, 'design_changed'])
  assert.equal(await LldSubmission.countDocuments(), 0)
  assert.equal(seen.length, 0)
})

test('input that is not a drawing or files is a 400, and a body over the limit is a 413', async () => {
  const { url } = await makeApp()
  const cookie = await signIn(url)
  await passHld(url, cookie)
  for (const body of [{}, { drawing: 'x', files: {} }, { ...BODY, files: undefined }, { ...BODY, names: undefined }, { ...BODY, files: { '../a.py': '' } }]) {
    assert.equal((await submit(url, cookie, body)).status, 400, JSON.stringify(body).slice(0, 60))
  }
  assert.equal((await submit(url, cookie, { ...BODY, files: { 'a.py': 'x'.repeat(600 * 1024) } })).status, 413)
  assert.equal(await LldSubmission.countDocuments(), 0)
})

// Intent: the reader is answered at once, polls, and reads the stored result; the job carries no identity or secret
test('a Submit is queued, judged on the runner and read back; a pass is Solved and listed', async () => {
  const { url, queue, seen } = await makeApp()
  const cookie = await signIn(url)
  const userId = await passHld(url, cookie)
  assert.deepEqual(await read(url, cookie, 'latest'), { solved: false, submission: null, result: null })
  const res = await submit(url, cookie)
  assert.equal(res.status, 202)
  const { submission } = await res.json()
  assert.equal(submission.status, 'queued')
  const row = await finished(queue, submission.id)
  // Why: the drawing and the code are needed only to run; a done row keeps neither
  assert.equal(row.input, undefined)
  assert.equal(row.pending, undefined)
  assert.equal(row.hldTestsVersion, 3)
  assert.deepEqual(Object.keys(seen[0].job).sort(), ['canvas', 'data', 'files', 'kind'])
  assert.ok(!JSON.stringify(seen[0]).includes(String(userId)))
  const got = await read(url, cookie, submission.id)
  assert.deepEqual([got.submission.status, got.submission.verdict, got.submission.passed, got.submission.testsVersion], ['done', 'Accepted', true, PROBLEM.testsVersion])
  assert.equal(got.result.results.length, PROBLEM.testIds.length)
  assert.equal((await read(url, cookie, 'latest')).solved, true)
  const progress = await (await call(url, 'GET', '/progress', { cookie })).json()
  assert.deepEqual(Object.keys(progress.lldPassed), [SLUG])
})

// Intent: another reader's submission is as absent as one that does not exist
test('a submission is readable by its own reader only', async () => {
  const { url, queue } = await makeApp()
  const mine = await signIn(url, 'good-a')
  await passHld(url, mine)
  const { submission } = await (await submit(url, mine)).json()
  await finished(queue, submission.id)
  const other = await signIn(url, 'good-b')
  assert.equal((await call(url, 'GET', `${URL}/${submission.id}`, { cookie: other })).status, 404)
  assert.equal((await call(url, 'GET', `${URL}/not-an-id`, { cookie: mine })).status, 404)
  assert.deepEqual(await read(url, other, 'latest'), { solved: false, submission: null, result: null })
})

// Intent: 21 section 11: one at a time, per reader, also when two presses arrive at once
test('one running Submit per reader', async () => {
  let release
  const gate = new Promise((r) => { release = r })
  const { url, queue } = await makeApp({ answer: async (s, request) => { await gate; return done(result())(s, request) } })
  const cookie = await signIn(url)
  await passHld(url, cookie)
  const [a, b] = await Promise.all([submit(url, cookie), submit(url, cookie)])
  assert.deepEqual([a.status, b.status].sort(), [202, 429])
  const again = await submit(url, cookie)
  assert.deepEqual([again.status, (await again.json()).error], [429, 'submission_pending'])
  release()
  await finished(queue, (await LldSubmission.findOne({}).lean())._id)
  assert.equal((await submit(url, cookie)).status, 202)
  await settle(queue)
})

// Intent: 10 a minute and 100 a day, counted on their own; a refused request uses none; a full line says busy
test('the rate limits and the full line', async () => {
  const { url, queue, clock } = await makeApp({ limit: { perMinute: 2, perDay: 3, maxWaiting: 1 } })
  const cookie = await signIn(url)
  await passHld(url, cookie)
  const one = async () => { const res = await submit(url, cookie); await settle(queue); return res }
  assert.equal((await submit(url, cookie, {})).status, 400)
  assert.equal((await one()).status, 202)
  assert.equal((await one()).status, 202)
  const limited = await one()
  assert.equal(limited.status, 429)
  assert.ok(Number(limited.headers.get('retry-after')) > 0)
  clock.t += 61 * 1000
  assert.equal((await one()).status, 202)
  clock.t += 61 * 1000
  assert.equal((await one()).status, 429)
  // another reader's row is already waiting
  await LldSubmission.create({ userId: (await require('../models/User').create({ googleSub: 'w', email: 'w@example.com' }))._id, problem: SLUG, status: 'queued', pending: true, testsVersion: 1, drawingHash: 'h', input: '{}', createdAt: new Date() })
  clock.t += 25 * 60 * 60 * 1000
  const busy = await submit(url, cookie)
  assert.deepEqual([busy.status, (await busy.json()).error], [503, 'judge_busy'])
})

// Intent: a busy runner is not a failure; a failed run is tried twice and ends as Judge Error, never a pass
test('busy waits without counting; failures end as Judge Error', async () => {
  let calls = 0
  const busy = await makeApp({ answer: async (s, request) => (++calls < 4 ? { status: 'busy' } : done(result())(s, request)) })
  let cookie = await signIn(busy.url, 'good-a')
  await passHld(busy.url, cookie)
  let { submission } = await (await submit(busy.url, cookie)).json()
  let row = await finished(busy.queue, submission.id, busy.clock)
  assert.deepEqual([row.verdict, row.attempts, calls], ['Accepted', 0, 4])
  busy.queue.stop()

  for (const [i, answer] of [
    async () => { throw new Error('runner_closed') },
    done({ stage: 'judge_error' }),
    done({ ...result(), results: [] }),
    async () => ({ status: 'done', attempt: 'another', result: result() }),
  ].entries()) {
    await LldPassed.deleteMany({})
    const app = await makeApp({ answer })
    cookie = await signIn(app.url, `good-f${i}`)
    await passHld(app.url, cookie)
    ;({ submission } = await (await submit(app.url, cookie)).json())
    row = await finished(app.queue, submission.id, app.clock)
    assert.deepEqual([row.verdict, row.passed, app.seen.length], ['Judge Error', false, 2], `case ${i}`)
    assert.equal(await LldPassed.countDocuments(), 0)
    app.queue.stop()
  }
})

// Intent: a deploy or a crash loses nothing: running rows go back, a vanished runner's lease runs out
test('recovery after a restart and after a lost runner', async () => {
  const { queue, clock } = await makeApp()
  const userId = (await require('../models/User').create({ googleSub: 'r', email: 'r@example.com' }))._id
  const row = (more) => LldSubmission.create({ userId, problem: SLUG, status: 'running', pending: true, testsVersion: 1, drawingHash: 'h', input: JSON.stringify(DESIGN), createdAt: new Date(clock.t), handedBy: 'old', attempt: 'x', leaseUntil: new Date(clock.t + 60000), ...more })
  const first = await row()
  assert.equal(await queue.recover(), 1)
  assert.equal((await LldSubmission.findById(first._id).lean()).status, 'queued')
  assert.equal((await finished(queue, first._id)).verdict, 'Accepted')

  const spent = await row({ restarts: 2 })
  await queue.recover()
  assert.equal((await LldSubmission.findById(spent._id).lean()).verdict, 'Judge Error')

  const expired = await row({ handedBy: 'someone', leaseUntil: new Date(clock.t - 1) })
  assert.equal(await queue.sweep(), 1)
  assert.equal((await finished(queue, expired._id, clock)).attempts, 1)
})

// Intent: the reader's rows and mark go with the account, and a run in flight is cut off and writes nothing
test('deleting the account removes the submissions and the mark, and cuts off a run', async () => {
  let aborted = false
  let started
  const running = new Promise((r) => { started = r })
  const { url, queue } = await makeApp({ answer: (s, request, { register }) => new Promise((resolve, reject) => { register(() => { aborted = true; reject(new Error('runner_aborted')) }); started() }) })
  require('../services/accountDeletion').onAccountDeleted((id) => queue.cancelUser(id))
  const cookie = await signIn(url)
  const userId = await passHld(url, cookie)
  await LldPassed.create({ userId, problem: SLUG, testsVersion: 1, passedAt: new Date() })
  assert.equal((await submit(url, cookie)).status, 202)
  await running
  assert.equal((await call(url, 'DELETE', '', { cookie, body: { confirm: 'delete my account' } })).status, 204)
  await queue.idle()
  assert.equal(aborted, true)
  assert.equal(await LldSubmission.countDocuments(), 0)
  assert.equal(await LldPassed.countDocuments(), 0)
})

// Intent: the history per problem stays bounded and the Solved mark outlives it
test('old submissions are trimmed, the Solved mark stays', async () => {
  const { url, queue, clock } = await makeApp({ limit: { perMinute: 100, perDay: 100 } })
  const cookie = await signIn(url)
  const userId = await passHld(url, cookie)
  await LldSubmission.insertMany(Array.from({ length: 20 }, (_, i) => ({ userId, problem: SLUG, status: 'done', verdict: 'Accepted', passed: true, testsVersion: 1, drawingHash: 'h', result: '{}', createdAt: new Date(clock.t - 1000 * (i + 1)) })))
  await LldPassed.create({ userId, problem: SLUG, testsVersion: 1, passedAt: new Date() })
  const { submission } = await (await submit(url, cookie)).json()
  await finished(queue, submission.id)
  assert.equal(await LldSubmission.countDocuments({ userId }), 20)
  assert.equal(await LldPassed.countDocuments({ userId }), 1)
})

// Why a real user: the guard after a write removes the rows of a reader who does not exist
const realUser = async (name) => (await require('../models/User').create({ googleSub: name, email: `${name}@example.com` }))._id
// a queued row written directly, for the tests that drive the queue without the route
const queuedRow = (userId, clock) => LldSubmission.create({ userId, problem: SLUG, status: 'queued', pending: true, testsVersion: 1, drawingHash: 'h', input: JSON.stringify(DESIGN), createdAt: new Date(clock.t) })

// Intent: a Submit that arrives while an empty or failing claim is in flight is still handed over, not left queued
test('a Submit queued during an empty or failed claim is not stranded', async (t) => {
  for (const [name, answer] of [['empty', () => null], ['failed', () => { throw new Error('db down') }]]) {
    const { queue, clock } = await makeApp()
    const userId = await realUser(name)
    const claim = repo.claim
    let row
    let calls = 0
    // Why only the first call is faked: it stands for a claim sent before the row existed
    const mock = t.mock.method(repo, 'claim', async (args) => {
      if (calls++) return claim(args)
      row = await queuedRow(userId, clock)
      queue.kick()
      return answer()
    })
    await settle(queue)
    assert.equal((await LldSubmission.findById(row._id).lean()).status, 'done', name)
    mock.mock.restore()
    queue.stop()
    await LldSubmission.deleteMany({})
  }
})

// Intent: whatever left a row queued with no kick, the watchdog picks it up
test('the sweep hands over a queued row nothing kicked for', async () => {
  const { queue, clock } = await makeApp()
  const row = await queuedRow(await realUser('swept'), clock)
  assert.equal(await queue.sweep(), 0)
  await queue.idle()
  assert.equal((await LldSubmission.findById(row._id).lean()).status, 'done')
  queue.stop()
})

// Intent: an account deleted between the run and the write leaves no Solved mark, though the finish matches no row
test('a pass written while the account is deleted leaves no Solved mark', async (t) => {
  const { queue, clock } = await makeApp()
  const User = require('../models/User')
  const userId = await realUser('gone')
  await queuedRow(userId, clock)
  const recordPassed = repo.recordPassed
  // Why here: the deletion lands after the row was seen current and before the mark is written
  t.mock.method(repo, 'recordPassed', async (args) => {
    await Promise.all([User.deleteOne({ _id: userId }), repo.deleteForUsers([userId])])
    return recordPassed(args)
  })
  await settle(queue)
  assert.equal(await LldPassed.countDocuments({ userId }), 0)
  queue.stop()
})

// Why (first-user test): past Submits for LLD were nowhere to be seen. The list is the reader's own, newest first, with only what a row shows
test('the list gives a reader\'s own past Submits, newest first, with counts and failed titles only', async () => {
  const bad = result({ verdict: 'Wrong Answer', patch: { 1: { status: 'fail' } } })
  let next = result()
  const { url, queue, clock } = await makeApp({ answer: (s, request) => done(next)(s, request) })
  const listOf = async (cookie) => (await call(url, 'GET', URL, { cookie })).json()
  assert.equal((await call(url, 'GET', URL)).status, 401)
  const cookie = await signIn(url, 'good-a')
  await passHld(url, cookie)
  assert.deepEqual(await listOf(cookie), { submissions: [] })
  for (const raw of [result(), bad]) {
    next = raw
    clock.t += 60000
    await finished(queue, (await (await submit(url, cookie)).json()).submission.id)
  }
  const { submissions } = await listOf(cookie)
  assert.deepEqual(submissions.map((s) => [s.verdict, s.passed, s.status]), [['Wrong Answer', false, 'done'], ['Accepted', true, 'done']])
  assert.deepEqual([submissions[0].ok, submissions[0].ran, submissions[0].failed], [PROBLEM.testIds.length - 1, PROBLEM.testIds.length, ['t1']])
  // never the drawing, the code or the result
  assert.deepEqual(Object.keys(submissions[0]).sort(), ['createdAt', 'failed', 'id', 'ok', 'passed', 'ran', 'status', 'verdict'])
  // a row stored before the list existed has no brief and reads the same
  await LldSubmission.updateMany({}, { $unset: { brief: '' } })
  assert.deepEqual((await listOf(cookie)).submissions, submissions)
  assert.deepEqual(await listOf(await signIn(url, 'good-b')), { submissions: [] })
})
