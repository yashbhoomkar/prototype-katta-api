// tests: Submit (JUDGE.md 6.1, 9.2, 10, 13): the routes, the judge queue, redaction of hidden tests, Accepted marking a problem solved, and account deletion.
// Most use a fake runner because the queue's rules are about what happens around a runner and a fake can fail, hang and lie on cue; the last use the real runner and worker.
const { test, after } = require('node:test')
const assert = require('node:assert/strict')
const crypto = require('node:crypto')
const fs = require('node:fs')
const os = require('node:os')
const path = require('node:path')
const User = require('../models/User')
const Progress = require('../models/Progress')
const Submission = require('../models/Submission')
const Workspace = require('../models/Workspace')
const ProblemStat = require('../models/ProblemStat')
const UserActivity = require('../models/UserActivity')
const { loadJudges } = require('../services/judgeStore')
const { createJudgeQueue } = require('../services/judgeQueue')
const { onAccountDeleted } = require('../services/accountDeletion')
const { toStored, judgeErrorStored } = require('../services/submissionResult')
const { createRunnerServer } = require('../judge/runner/server')
const { WorkerPool } = require('../judge/runner/pool')
const { useDatabase, serveApp, signIn, call, problemStore, componentStore } = require('./helpers')
const d = require('./fixtures/ordersDesign')

const servers = useDatabase()

// the problem the tests submit to; its judge is the fixture of ./fixtures/ordersDesign
const SLUG = 'order-status-updates'
// a second problem with a judge, for the tests about one reader's rows across problems
const OTHER = 'restaurant-search'

// a judges folder holding the fixture judge for two real problems, so a clientId can be reused across problems and a third problem has no judge
const judgesDir = fs.mkdtempSync(path.join(os.tmpdir(), 'katta-sub-judges-'))
for (const slug of [SLUG, OTHER]) fs.writeFileSync(path.join(judgesDir, `${slug}.json`), JSON.stringify({ ...d.judge(), slug }))
const judgeStore = loadJudges(judgesDir, problemStore)
// a store with only one judge, for the tests where the other real problem has none
const soloDir = fs.mkdtempSync(path.join(os.tmpdir(), 'katta-sub-solo-'))
fs.writeFileSync(path.join(soloDir, `${SLUG}.json`), JSON.stringify({ ...d.judge(), slug: SLUG }))
const soloStore = loadJudges(soloDir, problemStore)
after(() => { fs.rmSync(judgesDir, { recursive: true, force: true }); fs.rmSync(soloDir, { recursive: true, force: true }) })

// ---- helpers ----

// a fresh clientId per press of Submit, as the page makes one
const uuid = () => crypto.randomUUID()
// a valid Submit body: the reference design, with one thing changed per test through `extra`
const body = (extra = {}) => ({ canvas: d.canvas(), files: d.files(), clientId: uuid(), ...extra })
// polls instead of sleeping a fixed time, so a test is as fast as the queue and a stuck queue fails with a name, not a wrong assertion
const until = async (fn, what = 'condition', ms = 8000) => {
  const end = Date.now() + ms
  for (;;) {
    const v = await fn()
    if (v) return v
    if (Date.now() > end) throw new Error(`timed out waiting for ${what}`)
    await new Promise((r) => setTimeout(r, 15))
  }
}

// a result as judge/core returns it for an Accepted Submit (the shape of core/verdict.js and scaleStage.js), with the run time the runner adds
const acceptedResult = (extra = {}) => ({
  verdict: 'Accepted', stage: 'run', message: null, passed: 5, total: 5, hiddenPassed: true,
  results: [{ id: 'pay-and-store', title: 'A paid order is stored', status: 'passed', lines: 41 }],
  hints: [],
  scale: {
    estimate: false, bands: true,
    tests: [{ id: 'peak', title: 'peak', kind: 'load', hidden: false, status: 'passed', scale: 1, parts: [{ part: 'db', name: 'orders_db', band: 'under 70 %' }], functions: [{ name: 'get_menu', targetMs: 200, within: true }] }],
    score: { headroom: 2, maxRps: 800, atLeastMax: false, firstToBreak: { part: 'db', name: 'orders_db', side: 'writes' } },
  },
  ms: 1234,
  ...extra,
})

// a runner that answers on cue: `answer(request, n)` returns the answer frame, or throws to fail; calls records every request; register's abort ends a hung call
const fakeRunner = (answer = (req) => ({ status: 'done', attempt: req.attempt, result: acceptedResult() })) => {
  const calls = []
  const fn = async (socketPath, request, opts = {}) => {
    calls.push({ socketPath, request })
    let aborted
    const gone = new Promise((resolve) => opts.register && opts.register(() => resolve('aborted')))
    const out = await Promise.race([Promise.resolve().then(() => answer(request, calls.length)), gone])
    if (out === 'aborted') throw new Error('runner_aborted')
    aborted = out
    return aborted
  }
  fn.calls = calls
  return fn
}
// an answer that is held until the test lets it go: how a test keeps a submission `running` while it checks what the queue does around it
const gate = () => {
  let open
  const wait = new Promise((resolve) => { open = resolve })
  return { wait, open }
}

// a server with a queue on a fake runner; queue.stop() runs when the test ends so no timer or hand-over outlives it
const start = async (t, { runner = fakeRunner(), limits, queueOptions, judges = judgeStore, solutionStore } = {}) => {
  const queue = createJudgeQueue({ instances: ['sock-1'], judgeStore: judges, lookup: componentStore.lookup, runner, failedRetryMs: 0, busyRetryMs: 20, log: () => {}, ...queueOptions })
  t.after(() => queue.stop())
  const url = await serveApp(servers, { judgeStore: judges, solutionStore, submissionQueue: queue, submitLimits: limits })
  return { url, queue, runner }
}
// the three routes as a page calls them
const submit = (url, cookie, b = body(), slug = SLUG) => call(url, 'POST', `/problems/${slug}/submissions`, { cookie, body: b })
const getOne = (url, cookie, id, slug = SLUG) => call(url, 'GET', `/problems/${slug}/submissions/${id}`, { cookie })
const list = (url, cookie, slug = SLUG) => call(url, 'GET', `/problems/${slug}/submissions`, { cookie })
// waits for the page's polling to see `done`, as the real page does
const finished = async (url, cookie, id) => {
  let last
  await until(async () => { last = await (await getOne(url, cookie, id)).json(); return last.submission.status === 'done' }, 'the submission to finish')
  return last.submission
}
// the signed-in user's row, for tests that seed rows by hand
const userOf = (credential) => User.findOne({ email: `${credential}@example.com` }).lean()

// ---- the route's guards ----

// Intent: nobody reaches the queue without a session and the frontend's own Origin, and a refused request leaves nothing behind
test('Submit is 401 signed out, 403 for a foreign or missing Origin, and 404 for an unknown problem or one with no judge; none inserts a row', async (t) => {
  const { url } = await start(t, { judges: soloStore })
  assert.equal((await submit(url, undefined)).status, 401)
  const cookie = await signIn(url)
  for (const origin of ['http://evil.example', null]) {
    const res = await call(url, 'POST', `/problems/${SLUG}/submissions`, { cookie, origin, body: body() })
    assert.equal(res.status, 403)
    assert.deepEqual(await res.json(), { error: 'bad_origin' })
  }
  assert.equal((await submit(url, cookie, body(), 'no-such-problem')).status, 404)
  const noJudge = await submit(url, cookie, body(), OTHER)
  assert.equal(noJudge.status, 404)
  assert.deepEqual(await noJudge.json(), { error: 'Problem not found' })
  assert.equal(await Submission.countDocuments({}), 0)
})

// Intent: the reads need a session too, and answer no-store like everything under /me
test('the two reads are 401 signed out and no-store', async (t) => {
  const { url } = await start(t)
  assert.equal((await list(url, undefined)).status, 401)
  assert.equal((await getOne(url, undefined, '0'.repeat(24))).status, 401)
  const cookie = await signIn(url)
  assert.equal((await list(url, cookie)).headers.get('cache-control'), 'no-store')
})

// Intent: the route has its own 640 KB parser (a canvas and 200 KB of files are bigger than the default 100 KB), and a body over it is refused before anything is judged
test('a body of 150 KB passes the default parser limit, and one over 640 KB is 413', async (t) => {
  const { url } = await start(t)
  const cookie = await signIn(url)
  // 150 KB of code in 8 files of 19 KB each: over the default 100 KB parser, within every limit of the files half
  const files = d.files()
  for (let i = 0; i < 8; i++) files.files[`extra_${i}.py`] = `# ${'x'.repeat(19 * 1024)}\n`
  const big = await submit(url, cookie, body({ files }))
  assert.equal(big.status, 202)
  const huge = await call(url, 'POST', `/problems/${SLUG}/submissions`, { cookie, raw: JSON.stringify({ ...body(), pad: 'x'.repeat(700 * 1024) }) })
  assert.equal(huge.status, 413)
})

// ---- the body ----

// Intent: a bad body is a 400 that names the problem, never uses up the reader's quota, and creates no row
test('a bad clientId, canvas or files is 400 with the path, and uses none of the reader\'s quota', async (t) => {
  const { url } = await start(t, { limits: { perMinute: 1, perDay: 1 } })
  const cookie = await signIn(url)
  const badCanvas = d.canvas()
  badCanvas.nodes[0].pos = [0, 0]
  const badFiles = d.files()
  badFiles.files['Bad.py'] = 'x = 1\n'
  const cases = [
    [body({ clientId: 'not-a-uuid' }), /clientId must be a UUID/],
    [body({ clientId: undefined }), /clientId must be a UUID/],
    [body({ canvas: badCanvas }), /canvas\.nodes\[0\]\.pos/],
    [body({ canvas: null }), /canvas/],
    [body({ files: badFiles }), /files\.files has the path "Bad\.py"/],
    [body({ files: null }), /files/],
  ]
  for (const [b, pattern] of cases) {
    const res = await submit(url, cookie, b)
    assert.equal(res.status, 400)
    assert.match((await res.json()).error, pattern)
  }
  assert.equal(await Submission.countDocuments({}), 0)
  // with a quota of one a minute and one a day, the first valid Submit still goes in: the refusals above cost nothing
  assert.equal((await submit(url, cookie)).status, 202)
})

// ---- the happy path ----

// Intent: Submit answers at once with an id to poll, the row holds the canonical canvas and files, and the runner is given the whole job (the full judge and the components in use)
test('Submit returns 202 with an id, and the queue hands the runner the full judge file, the canvas, the files and only the components the canvas uses', async (t) => {
  const { url, runner } = await start(t)
  const cookie = await signIn(url)
  const b = body()
  const res = await submit(url, cookie, b)
  assert.equal(res.status, 202)
  const { submission } = await res.json()
  assert.deepEqual(Object.keys(submission), ['id', 'status'])
  assert.equal(submission.status, 'queued')
  const done = await finished(url, cookie, submission.id)
  assert.equal(done.verdict, 'Accepted')

  assert.equal(runner.calls.length, 1)
  const { request, socketPath } = runner.calls[0]
  assert.equal(socketPath, 'sock-1')
  assert.equal(request.job.mode, 'submit')
  // the hidden tests go to the runner (it is the one place they may go) and the public file would be refused by Submit
  assert.ok(request.job.judge.correctness.some((x) => x.hidden === true), 'the full judge file, hidden tests included')
  assert.deepEqual(request.job.canvas, JSON.parse(JSON.stringify(request.job.canvas)))
  const used = [...new Set(b.canvas.nodes.map((n) => n.component))].sort()
  assert.deepEqual(request.job.lookup.map(([id]) => id).sort(), used)
  for (const [, spec] of request.job.lookup) {
    assert.ok(spec.model !== undefined && spec.defaults && spec.role, 'the scale stage needs the model, the defaults and the role')
    assert.equal(spec.propsByKey, undefined, 'a Map does not cross JSON; the runner rebuilds it')
  }
  assert.equal(request.job.files.language, 'python')
})

// Intent: a design written as folders (JUDGE.md 3.4) is validated, stored and handed to the runner with its paths as written, and GET gives it back unchanged
test('a submission with files in folders is stored as sent and handed to the runner with its folder paths', async (t) => {
  const { url, runner } = await start(t)
  const cookie = await signIn(url)
  const canvas = d.canvas()
  const files = d.files()
  // every file moves into a folder of its own, and the canvas points at the entry files
  const moved = Object.fromEntries(Object.keys(files.files).map((name) => [`${name.slice(0, -3)}/main.py`, files.files[name]]))
  for (const n of canvas.nodes) if (n.file) n.file = `${n.file.slice(0, -3)}/main.py`
  files.files = moved
  const res = await submit(url, cookie, body({ canvas, files }))
  assert.equal(res.status, 202)
  const { submission } = await res.json()
  const done = await finished(url, cookie, submission.id)
  assert.deepEqual(Object.keys(done.files.files).sort(), Object.keys(moved).sort())
  assert.deepEqual(done.canvas.nodes.filter((n) => n.file).map((n) => n.file).sort(), canvas.nodes.filter((n) => n.file).map((n) => n.file).sort())
  assert.deepEqual(Object.keys(runner.calls[0].request.job.files.files).sort(), Object.keys(moved).sort())
})

// Intent: the finished submission is the stored copy: the verdict, the canvas and files as saved, the results and the bands, and never the run time
test('GET one gives the done submission with the canvas, the files and the result, and never ms', async (t) => {
  const { url } = await start(t)
  const cookie = await signIn(url)
  const { submission } = await (await submit(url, cookie)).json()
  const done = await finished(url, cookie, submission.id)
  assert.equal(done.verdict, 'Accepted')
  assert.equal(done.passed, 5)
  assert.equal(done.total, 5)
  assert.equal(done.hiddenPassed, true)
  assert.deepEqual(done.score, { maxRps: 800, headroom: 2, atLeastMax: false, bottleneck: 'orders_db' })
  assert.deepEqual(done.scale.tests[0].parts, [{ part: 'db', name: 'orders_db', band: 'under 70 %' }])
  assert.equal(done.scale.estimate, false)
  assert.equal(done.scale.bands, true)
  assert.deepEqual(done.canvas, d.canvas())
  assert.deepEqual(done.files, d.files())
  assert.equal(done.results[0].id, 'pay-and-store')
  assert.ok(done.finishedAt && done.createdAt)
  assert.ok(!JSON.stringify(done).includes('"ms"'), 'the run time is for us only')
  // the row keeps it, and the judge's version
  const row = await Submission.findById(submission.id).lean()
  assert.equal(row.ms, 1234)
  assert.equal(row.judgeVersion, 1)
  assert.equal(row.pending, undefined, 'done frees the reader\'s pending slot')
  assert.equal(row.attempt, undefined)
  assert.equal(row.leaseUntil, undefined)
  assert.equal(row.verdict, 'Accepted')
  assert.equal(typeof row.canvas, 'string')
})

// Intent: while it waits, the page gets only what it needs to keep polling; it never gets another reader's submission, or one of another problem
test('GET one of a queued submission is small, and only the reader\'s own submission for that problem is found', async (t) => {
  const g = gate()
  const { url } = await start(t, { runner: fakeRunner(() => g.wait) })
  const ada = await signIn(url, 'good-ada')
  const bob = await signIn(url, 'good-bob')
  const { submission } = await (await submit(url, ada)).json()
  const running = await until(async () => { const s = (await (await getOne(url, ada, submission.id)).json()).submission; return s.status === 'running' && s }, 'the row to be handed over')
  assert.deepEqual(Object.keys(running), ['id', 'status', 'createdAt'])
  assert.equal((await getOne(url, bob, submission.id)).status, 404, 'another reader\'s id is a plain 404')
  assert.equal((await getOne(url, ada, submission.id, OTHER)).status, 404, 'the id under another problem is not found')
  assert.equal((await getOne(url, ada, 'not-an-id')).status, 404)
  assert.equal((await getOne(url, ada, '0'.repeat(24))).status, 404)
  g.open({ status: 'done', attempt: 'x', result: acceptedResult() })
})

// ---- idempotency ----

// Intent: a retried request (a lost response, a double click) gets the same submission to poll, and the runner judges it once
test('a retry with the same clientId returns the same submission and judges it once, also after it is done', async (t) => {
  const { url, runner } = await start(t)
  const cookie = await signIn(url)
  const b = body()
  const first = await (await submit(url, cookie, b)).json()
  const retry = await submit(url, cookie, b)
  assert.equal(retry.status, 202)
  assert.equal((await retry.json()).submission.id, first.submission.id)
  await finished(url, cookie, first.submission.id)
  const late = await (await submit(url, cookie, b)).json()
  assert.equal(late.submission.id, first.submission.id)
  assert.equal(late.submission.status, 'done')
  assert.equal(await Submission.countDocuments({}), 1)
  assert.equal(runner.calls.length, 1)
  // the same UUID in capitals is the same clientId
  const loud = await (await submit(url, cookie, { ...b, clientId: b.clientId.toUpperCase() })).json()
  assert.equal(loud.submission.id, first.submission.id)
})

// Intent: a clientId belongs to one press of Submit on one problem; seen again for another problem it is a bug or a replay, and says so
test('a clientId already used for another problem is 409 client_id_reused', async (t) => {
  const { url } = await start(t)
  const cookie = await signIn(url)
  const b = body()
  assert.equal((await submit(url, cookie, b)).status, 202)
  const res = await submit(url, cookie, b, OTHER)
  assert.equal(res.status, 409)
  assert.deepEqual(await res.json(), { error: 'client_id_reused' })
})

// Intent: the same clientId is per reader, so one reader's UUID never finds (or blocks) another's
test('two readers can use the same clientId', async (t) => {
  const { url } = await start(t)
  const ada = await signIn(url, 'good-ada')
  const bob = await signIn(url, 'good-bob')
  const b = body()
  const a = await (await submit(url, ada, b)).json()
  const x = await (await submit(url, bob, b)).json()
  assert.notEqual(a.submission.id, x.submission.id)
})

// ---- the fair queue ----

// Intent: one at a time per reader, enforced by the database; the refusal uses no quota, and the reader can submit again once the first is done
test('a second Submit while one is queued or running is 429 submission_pending, and works again after the first finishes', async (t) => {
  const g = gate()
  const { url } = await start(t, { runner: fakeRunner(() => g.wait), limits: { perMinute: 3, perDay: 100 } })
  const cookie = await signIn(url)
  const first = await (await submit(url, cookie)).json()
  const refused = await submit(url, cookie)
  assert.equal(refused.status, 429)
  assert.deepEqual(await refused.json(), { error: 'submission_pending' })
  assert.ok(Number(refused.headers.get('retry-after')) > 0)
  assert.equal((await submit(url, cookie)).status, 429)
  // a retry of the first is still its own submission, not a refusal
  const row = await Submission.findById(first.submission.id).lean()
  g.open(null)
  await until(async () => (await Submission.findById(first.submission.id).lean()).status === 'done', 'the first to end')
  assert.equal(row.pending, true)
  // the refusals cost no quota: with 3 a minute and one used, two more Submits still fit
  assert.equal((await submit(url, cookie)).status, 202)
  await until(async () => (await Submission.countDocuments({ status: 'done' })) === 2, 'the second to end')
  assert.equal((await submit(url, cookie)).status, 202)
})

// Intent: JUDGE.md 7.1: a run the backstop cut off is its own verdict, Judge Timeout, stored and shown like any other and never a Judge Error
test('a Judge Timeout from the runner is stored as that verdict, with its message', async (t) => {
  const timeout = { verdict: 'Judge Timeout', stage: 'compile', message: 'cut off by the time limit; long built-in work on big data is the usual cause', passed: 0, total: 5, hiddenPassed: false, results: [], hints: [], ms: 30010 }
  const { url } = await start(t, { runner: fakeRunner((req) => ({ status: 'done', attempt: req.attempt, result: timeout })) })
  const cookie = await signIn(url)
  const { submission } = await (await submit(url, cookie)).json()
  const done = await finished(url, cookie, submission.id)
  assert.equal(done.verdict, 'Judge Timeout')
  assert.match(done.message, /cut off by the time limit/)
  assert.equal(done.total, 5)
})

// Intent: two Submits sent at the same moment cannot both get in; the unique partial index decides, not a read-then-write
test('two Submits at once from one reader: exactly one is accepted', async (t) => {
  const g = gate()
  const { url } = await start(t, { runner: fakeRunner(() => g.wait) })
  const cookie = await signIn(url)
  const results = await Promise.all(Array.from({ length: 6 }, () => submit(url, cookie)))
  const statuses = results.map((r) => r.status).sort()
  assert.deepEqual(statuses, [202, 429, 429, 429, 429, 429])
  assert.equal(await Submission.countDocuments({ pending: true }), 1)
})

// Intent: another reader's pending submission never blocks me
test('one reader\'s pending submission does not block another', async (t) => {
  const g = gate()
  const { url } = await start(t, { runner: fakeRunner(() => g.wait) })
  const ada = await signIn(url, 'good-ada')
  const bob = await signIn(url, 'good-bob')
  assert.equal((await submit(url, ada)).status, 202)
  assert.equal((await submit(url, bob)).status, 202)
})

// Intent: with ten readers already waiting the API says so (503 with Retry-After) instead of growing the queue; a refusal uses no quota
test('a full waiting room is 503 judge_busy with Retry-After, and uses no quota', async (t) => {
  const g = gate()
  const { url } = await start(t, { runner: fakeRunner(() => g.wait), limits: { perMinute: 1, perDay: 1 } })
  const cookie = await signIn(url)
  const others = []
  for (let i = 0; i < 10; i++) {
    others.push({ userId: new (require('mongoose').Types.ObjectId)(), problem: SLUG, clientId: uuid(), status: 'queued', pending: true, canvas: '{}', files: '{}', createdAt: new Date(Date.now() + i) })
  }
  await Submission.insertMany(others)
  const busy = await submit(url, cookie)
  assert.equal(busy.status, 503)
  assert.deepEqual(await busy.json(), { error: 'judge_busy' })
  assert.ok(Number(busy.headers.get('retry-after')) > 0)
  // room again: the next Submit goes in on the single quota the refusal did not use
  await Submission.deleteOne({ userId: others[0].userId })
  assert.equal((await submit(url, cookie)).status, 202)
})

// ---- the limits ----

// Intent: 10 a minute and 100 a day, counted only when a submission is inserted; the answer is the shared 429 with Retry-After
test('the per-minute limit refuses the next Submit with 429 and Retry-After, and a retry or a refusal counts for nothing', async (t) => {
  const { url } = await start(t, { limits: { perMinute: 2, perDay: 100 } })
  const cookie = await signIn(url)
  const a = body()
  const first = await (await submit(url, cookie, a)).json()
  // retries of the same clientId: not inserted, so not counted
  for (let i = 0; i < 4; i++) assert.equal((await submit(url, cookie, a)).status, 202)
  await finished(url, cookie, first.submission.id)
  assert.equal((await submit(url, cookie)).status, 202)
  await until(async () => (await Submission.countDocuments({ status: 'done' })) === 2, 'two to end')
  const limited = await submit(url, cookie)
  assert.equal(limited.status, 429)
  assert.deepEqual(await limited.json(), { error: 'too_many_requests' })
  assert.ok(Number(limited.headers.get('retry-after')) >= 1)
  // another reader has a quota of their own
  assert.equal((await submit(url, await signIn(url, 'good-bob'))).status, 202)
})

// Intent: JUDGE.md 13: the day's limit is separate from the minute's, so a reader who waits out the minute still gets a 429 once the day's quota is used.
test('the per-day limit holds beyond the minute window', async (t) => {
  const { url } = await start(t, { limits: { perMinute: 100, perDay: 2 } })
  const cookie = await signIn(url)
  for (let i = 0; i < 2; i++) {
    const s = await (await submit(url, cookie)).json()
    await finished(url, cookie, s.submission.id)
  }
  const limited = await submit(url, cookie)
  assert.equal(limited.status, 429)
  // the wait is hours, not seconds: it is the day window
  assert.ok(Number(limited.headers.get('retry-after')) > 3600)
})

// Intent: the history of one reader on one problem is newest first and at most 50, with the fields the page's history list needs and nothing of the hidden side
test('the list is newest first, at most 50, the reader\'s own rows for this problem, with only the list fields', async (t) => {
  const { url } = await start(t)
  const cookie = await signIn(url, 'good-ada')
  await signIn(url, 'good-bob')
  const ada = await userOf('good-ada')
  const bob = await userOf('good-bob')
  const base = Date.now() - 1000 * 1000
  const row = (userId, problem, i, extra = {}) => ({ userId, problem, clientId: uuid(), status: 'done', canvas: '{}', files: '{}', verdict: 'Wrong Answer', passed: 2, total: 5, hiddenPassed: false, result: '{"results":[],"hints":[]}', ms: 7, createdAt: new Date(base + i * 1000), finishedAt: new Date(base + i * 1000 + 500), ...extra })
  await Submission.insertMany([
    ...Array.from({ length: 55 }, (_, i) => row(ada._id, SLUG, i)),
    row(ada._id, OTHER, 100),
    row(bob._id, SLUG, 101),
    row(ada._id, SLUG, 200, { verdict: 'Accepted', passed: 5, hiddenPassed: true, score: { maxRps: 800, headroom: 2, atLeastMax: false, bottleneck: 'orders_db' } }),
  ])
  const { submissions } = await (await list(url, cookie)).json()
  assert.equal(submissions.length, 50)
  assert.equal(submissions[0].verdict, 'Accepted')
  assert.deepEqual(Object.keys(submissions[0]), ['id', 'status', 'verdict', 'passed', 'total', 'hiddenPassed', 'score', 'solvedWithSolution', 'phase', 'createdAt'])
  assert.deepEqual(submissions[0].score, { maxRps: 800, headroom: 2, atLeastMax: false, bottleneck: 'orders_db' })
  const times = submissions.map((s) => Date.parse(s.createdAt))
  assert.deepEqual([...times].sort((a, b) => b - a), times)
  assert.ok(!JSON.stringify(submissions).includes('"ms"'))
  // each problem has its own history: the one row of the other problem is all that list shows
  assert.equal((await (await list(url, cookie, OTHER)).json()).submissions.length, 1)
})

// Intent: the 51st row deletes the oldest one that is not the reader's earliest Accepted, so the mark and its files always remain, and the row in flight is never deleted
test('the 51st submission deletes the oldest row that is not the earliest Accepted', async (t) => {
  const { url } = await start(t, { limits: { perMinute: 100, perDay: 100 } })
  const cookie = await signIn(url)
  const ada = await userOf('good')
  const base = Date.now() - 100000 * 1000
  const rows = Array.from({ length: 50 }, (_, i) => ({
    userId: ada._id, problem: SLUG, clientId: uuid(), status: 'done', canvas: '{}', files: '{}', verdict: i === 0 || i === 1 ? 'Accepted' : 'Wrong Answer',
    passed: 0, total: 5, result: '{}', createdAt: new Date(base + i * 1000), finishedAt: new Date(base + i * 1000 + 1),
  }))
  const seeded = await Submission.insertMany(rows)
  const earliestAccepted = seeded[0]._id
  const second = seeded[1]._id
  assert.equal((await submit(url, cookie)).status, 202)
  assert.equal(await Submission.countDocuments({ userId: ada._id, problem: SLUG }), 50)
  assert.ok(await Submission.exists({ _id: earliestAccepted }), 'the earliest Accepted is kept even though it is the oldest')
  assert.ok(!(await Submission.exists({ _id: second })), 'the next oldest is the one deleted')
})

// ---- what a reader never sees of a hidden test ----

// a result as core would never return it, to prove the second line of defence: every kind of detail a hidden test must not show, put where it could leak
const leaky = () => ({
  verdict: 'Wrong Answer', stage: 'run', message: 'place_order("SECRET-INPUT") returned 0', passed: 4, total: 5, hiddenPassed: false,
  results: [
    { id: 'pay-and-store', title: 'A paid order is stored', status: 'passed', lines: 41, log: 'visible log line' },
    {
      id: 'survives-restart', title: 'An order survives a restart of the services', hidden: true, status: 'failed', verdict: 'Runtime Error', message: 'ValueError: SECRET-INPUT',
      lines: 99, log: 'SECRET-LOG', failure: { step: 3, input: 'SECRET-INPUT', error: { type: 'ValueError', message: 'SECRET-INPUT', traceback: [{ file: 'order_service.py', line: 77 }] } },
    },
  ],
  hints: [],
  failed: { id: 'survives-restart', title: 'An order survives a restart of the services', hidden: true, extra: 'SECRET-INPUT' },
  errors: [{ code: 'compile', message: 'SECRET-INPUT' }],
  scale: {
    estimate: true, bands: false,
    tests: [
      { id: 'lunch-rush', title: 'A lunch rush is handled', kind: 'load', hidden: true, status: 'failed', message: 'orders_db is over 100 % busy at 3 x the peak', parts: [{ part: 'db', busy: 1.234 }], scale: 3 },
      { id: 'peak', title: 'peak', kind: 'load', hidden: false, status: 'passed', parts: [{ part: 'db', name: 'orders_db', band: 'under 70 %', busy: 0.4321 }], functions: [{ name: 'get_menu', targetMs: 200, within: true, latencyMs: 123.4 }] },
    ],
    score: null,
  },
  ms: 987,
})

// Intent: JUDGE.md 7.2 holds in the stored row and in the response: a hidden test is its title only, whatever the runner sent
test('whatever a hidden test carried, the stored submission and the response hold only its title, and the scale figures are bands', async (t) => {
  const { url } = await start(t, { runner: fakeRunner((req) => ({ status: 'done', attempt: req.attempt, result: leaky() })) })
  const cookie = await signIn(url)
  const { submission } = await (await submit(url, cookie)).json()
  const done = await finished(url, cookie, submission.id)
  const row = await Submission.findById(submission.id).lean()
  for (const text of [JSON.stringify(done), JSON.stringify(row)]) {
    assert.ok(!text.includes('SECRET'), 'no hidden input, log, message or exception reaches the reader or the stored row')
    assert.ok(!text.includes('traceback'))
    assert.ok(!text.includes('1.234') && !text.includes('0.4321') && !text.includes('123.4'), 'no exact figure')
  }
  assert.equal(done.verdict, 'Wrong Answer')
  assert.equal(done.message, null)
  assert.deepEqual(done.failed, { id: 'survives-restart', title: 'An order survives a restart of the services', hidden: true, group: 'problem' })
  assert.deepEqual(done.results[1], { id: 'survives-restart', title: 'An order survives a restart of the services', hidden: true, group: 'problem', status: 'failed', verdict: 'Runtime Error' })
  assert.equal(done.results[0].log, 'visible log line', 'a visible test keeps its log')
  assert.equal(done.errors, undefined)
  assert.deepEqual(done.scale.tests[0], { id: 'lunch-rush', title: 'A lunch rush is handled', kind: 'load', hidden: true, group: 'problem', status: 'failed', message: 'orders_db is over 100 % busy at 3 x the peak' })
  assert.equal(done.scale.estimate, false)
  assert.equal(done.scale.bands, true)
  assert.deepEqual(done.scale.tests[1].parts, [{ part: 'db', name: 'orders_db', band: 'under 70 %' }])
  assert.deepEqual(done.scale.tests[1].functions, [{ name: 'get_menu', targetMs: 200, within: true }])
  assert.equal(done.passed, 4)
  assert.equal(done.total, 5)
  assert.equal(row.ms, 987)
})

// Intent: the redactor itself, with no database: an unknown verdict is not a result, a Judge Error result is the fixed one, and a huge log cannot make the row huge
test('toStored refuses an unknown verdict, caps a log, drops a log and failure details past the size limit, and judgeErrorStored is the fixed result', () => {
  assert.equal(toStored({ verdict: 'Probably Fine' }), null)
  assert.equal(toStored(null), null)
  assert.equal(toStored('Accepted'), null)
  const big = acceptedResult({ results: [{ id: 'a', title: 'A', status: 'passed', log: 'x'.repeat(100 * 1024) }] })
  const capped = JSON.parse(toStored(big).result)
  assert.equal(capped.results[0].log.length, 64 * 1024)
  const huge = acceptedResult({ results: Array.from({ length: 12 }, (_, i) => ({ id: `t${i}`, title: `T${i}`, status: 'failed', log: 'y'.repeat(60 * 1024), failure: { got: 'z'.repeat(10 * 1024) } })) })
  const small = JSON.parse(toStored(huge).result)
  assert.ok(small.results.every((r) => r.log === undefined && r.failure === undefined && r.title))
  const err = judgeErrorStored(5)
  assert.equal(err.verdict, 'Judge Error')
  assert.equal(err.total, 5)
  assert.deepEqual(JSON.parse(err.result), { stage: 'run', message: 'the judge failed; please submit again', results: [], hints: [] })
  // a verdict with no score stores none
  assert.equal(toStored({ ...acceptedResult(), scale: undefined }).score, null)
})

// ---- the runner fails ----

// Intent: JUDGE.md 6.1: the first failure puts the row back (and counts one attempt), the second ends it as Judge Error, and the reader may submit again at once
test('a runner that fails twice ends the submission as Judge Error, and the reader can submit again', async (t) => {
  const failing = fakeRunner(() => { throw new Error('connect ECONNREFUSED') })
  const { url } = await start(t, { runner: failing })
  const cookie = await signIn(url)
  const { submission } = await (await submit(url, cookie)).json()
  const done = await finished(url, cookie, submission.id)
  assert.equal(failing.calls.length, 2, 'tried twice, no more')
  assert.equal(done.verdict, 'Judge Error')
  assert.equal(done.message, 'the judge failed; please submit again')
  assert.equal(done.passed, 0)
  assert.equal(done.total, 5, 'the visible tests of the judge, so the page can say 0 of 5')
  assert.deepEqual(done.results, [])
  const row = await Submission.findById(submission.id).lean()
  assert.equal(row.attempts, 2)
  assert.equal(row.pending, undefined)
  // the slot is free
  assert.equal((await submit(url, cookie)).status, 202)
})

// Intent: a runner that answers "error", a nonsense answer, a verdict nobody knows, and an answer for another attempt are all failures of the attempt, never a stored result
test('an error frame, an unknown verdict and an answer to another attempt are failures, and the second success is stored', async (t) => {
  const answers = [
    () => ({ status: 'error', error: 'judge_failed' }),
    (req) => ({ status: 'done', attempt: 'some-other-attempt', result: acceptedResult() }),
  ]
  const runner = fakeRunner((req, n) => answers[n - 1](req))
  const { url } = await start(t, { runner })
  const cookie = await signIn(url)
  const { submission } = await (await submit(url, cookie)).json()
  const done = await finished(url, cookie, submission.id)
  assert.equal(done.verdict, 'Judge Error', 'the second failure ends it')
  const unknown = fakeRunner((req) => ({ status: 'done', attempt: req.attempt, result: { verdict: 'Probably Fine' } }))
  const second = await start(t, { runner: unknown })
  const cookie2 = await signIn(second.url, 'good-bob')
  const s2 = await (await submit(second.url, cookie2)).json()
  assert.equal((await finished(second.url, cookie2, s2.submission.id)).verdict, 'Judge Error')
  assert.equal(unknown.calls.length, 2)
})

// Intent: one failure and then a good run is a normal result: the row went back to the queue once and the reader sees only the verdict
test('a single failure is retried, and the result of the second hand-over is the one stored', async (t) => {
  const runner = fakeRunner((req, n) => {
    if (n === 1) throw new Error('socket closed')
    return { status: 'done', attempt: req.attempt, result: acceptedResult() }
  })
  const { url } = await start(t, { runner })
  const cookie = await signIn(url)
  const { submission } = await (await submit(url, cookie)).json()
  const done = await finished(url, cookie, submission.id)
  assert.equal(done.verdict, 'Accepted')
  assert.equal(runner.calls.length, 2)
  assert.notEqual(runner.calls[0].request.attempt, runner.calls[1].request.attempt, 'every hand-over has a new attempt id')
  assert.equal((await Submission.findById(submission.id).lean()).attempts, 1)
})

// Intent: a busy runner is the runner's own judgement that it is not idle; it is not the submission's failure, and nothing is counted
test('a busy answer puts the row back with no attempt counted, and it runs when the runner is free', async (t) => {
  const runner = fakeRunner((req, n) => (n <= 2 ? { status: 'busy' } : { status: 'done', attempt: req.attempt, result: acceptedResult() }))
  const { url } = await start(t, { runner })
  const cookie = await signIn(url)
  const { submission } = await (await submit(url, cookie)).json()
  const done = await finished(url, cookie, submission.id)
  assert.equal(done.verdict, 'Accepted')
  assert.equal(runner.calls.length, 3)
  assert.equal((await Submission.findById(submission.id).lean()).attempts, 0)
})

// Intent: a problem that lost its judge after the reader submitted cannot be judged, and retrying would not help
test('a submission for a problem whose judge is gone ends as Judge Error without calling a runner', async (t) => {
  const runner = fakeRunner()
  const { queue } = await start(t, { runner, judges: soloStore })
  const user = await User.create({ googleSub: 'stale', email: 'stale@example.com' })
  const row = await Submission.create({ userId: user._id, problem: OTHER, clientId: uuid(), status: 'queued', pending: true, canvas: '{}', files: '{}', createdAt: new Date() })
  await queue.kick()
  const done = await until(async () => { const r = await Submission.findById(row._id).lean(); return r.status === 'done' && r }, 'the stale row to end')
  assert.equal(done.verdict, 'Judge Error')
  assert.equal(done.total, 0)
  assert.equal(runner.calls.length, 0)
})

// ---- the watchdog and the startup pass ----

// a running row as the queue leaves it at hand-over
const runningRow = (userId, extra = {}) => ({ userId, problem: SLUG, clientId: uuid(), status: 'running', pending: true, attempt: crypto.randomBytes(6).toString('hex'), leaseUntil: new Date(Date.now() - 1000), handedBy: 'old', canvas: '{}', files: '{}', createdAt: new Date(), ...extra })

// Intent: a lease that ran out (the runner crashed, was killed, restarted) puts the row back in the queue; the second expiry is Judge Error
test('the watchdog puts back a row whose lease expired, counts it, and ends the second expiry as Judge Error; a live lease is left alone', async (t) => {
  const hold = fakeRunner(() => new Promise(() => {}))
  const { queue } = await start(t, { runner: hold })
  const [a, b, c] = await Promise.all(['a', 'b', 'c'].map((n) => User.create({ googleSub: n, email: `${n}@example.com` })))
  const expired = await Submission.create(runningRow(a._id))
  const second = await Submission.create(runningRow(b._id, { attempts: 1 }))
  const live = await Submission.create(runningRow(c._id, { leaseUntil: new Date(Date.now() + 60000) }))
  assert.equal(await queue.sweep(), 2)
  const first = await Submission.findById(expired._id).lean()
  assert.equal(first.attempts, 1)
  // it was handed over again at once (the queue kicked), with a new attempt id
  assert.equal(first.status, 'running')
  assert.notEqual(first.attempt, expired.attempt)
  assert.equal(first.handedBy, queue.processId)
  const ended = await Submission.findById(second._id).lean()
  assert.equal(ended.status, 'done')
  assert.equal(ended.verdict, 'Judge Error')
  assert.equal(ended.attempts, 2)
  assert.equal(ended.pending, undefined)
  const untouched = await Submission.findById(live._id).lean()
  assert.equal(untouched.attempt, live.attempt)
  assert.equal(untouched.attempts, 0)
})

// Intent: a result from an older hand-over, even one arriving after the row was put back, is ignored: a verdict is written once
test('a late result of an older attempt matches nothing and is ignored', async (t) => {
  const g = gate()
  const runner = fakeRunner((req, n) => (n === 1 ? g.wait.then(() => ({ status: 'done', attempt: req.attempt, result: acceptedResult() })) : new Promise(() => {})))
  // two instances: the slow one is still busy with the old attempt, so the put-back row goes to the other
  const { url, queue } = await start(t, { runner, queueOptions: { instances: ['s1', 's2'] } })
  const cookie = await signIn(url)
  const { submission } = await (await submit(url, cookie)).json()
  await until(() => runner.calls.length === 1, 'the first hand-over')
  // the lease runs out while the first runner is slow
  await Submission.updateOne({ _id: submission.id }, { $set: { leaseUntil: new Date(Date.now() - 1) } })
  await queue.sweep()
  await until(() => runner.calls.length === 2, 'the second hand-over')
  g.open()
  await new Promise((r) => setTimeout(r, 100))
  const row = await Submission.findById(submission.id).lean()
  assert.equal(row.status, 'running', 'the old result did not finish the row')
  assert.equal(row.verdict, undefined)
  assert.equal(await Progress.countDocuments({}), 0, 'and ticked nothing')
})

// Intent: a deploy must never push a submission towards Judge Error: rows of an earlier API process go back in the queue as restarts, not failures; a third restart ends it
test('startup puts the running rows of earlier processes back as restarts, not failures, and a third one ends as Judge Error', async (t) => {
  const hold = fakeRunner(() => new Promise(() => {}))
  const { queue } = await start(t, { runner: hold })
  const users = await Promise.all(['a', 'b', 'c'].map((n) => User.create({ googleSub: n, email: `${n}@example.com` })))
  const early = await Submission.create(runningRow(users[0]._id, { leaseUntil: new Date(Date.now() + 60000) }))
  const spent = await Submission.create(runningRow(users[1]._id, { restarts: 2, leaseUntil: new Date(Date.now() + 60000) }))
  const mine = await Submission.create(runningRow(users[2]._id, { handedBy: queue.processId, leaseUntil: new Date(Date.now() + 60000) }))
  assert.equal(await queue.recover(), 2)
  const back = await Submission.findById(early._id).lean()
  assert.equal(back.status, 'queued')
  assert.equal(back.restarts, 1)
  assert.equal(back.attempts, 0, 'a restart is not a failure')
  assert.equal(back.attempt, undefined)
  const ended = await Submission.findById(spent._id).lean()
  assert.equal(ended.verdict, 'Judge Error')
  assert.equal(ended.restarts, 3)
  assert.equal(ended.pending, undefined)
  assert.equal((await Submission.findById(mine._id).lean()).status, 'running', 'this process\'s own hand-over is not an earlier process\'s')
})

// Intent: queued work waits in the database through a restart: a new queue picks up what the old one left
test('start() hands queued rows to the runner, oldest first', async (t) => {
  const order = []
  const runner = fakeRunner((req) => { order.push(req.job.canvas.nodes.length); return { status: 'done', attempt: req.attempt, result: acceptedResult() } })
  const queue = createJudgeQueue({ instances: ['s'], judgeStore, lookup: componentStore.lookup, runner })
  t.after(() => queue.stop())
  const a = await User.create({ googleSub: 'a', email: 'a@example.com' })
  const b = await User.create({ googleSub: 'b', email: 'b@example.com' })
  const canvasWith = (n) => JSON.stringify({ v: 1, nodes: Array.from({ length: n }, (_, i) => ({ id: `n${i}`, component: 'client', pos: [0, 0, 0] })), groups: [], edges: [] })
  await Submission.create({ userId: b._id, problem: SLUG, clientId: uuid(), status: 'queued', pending: true, canvas: canvasWith(2), files: JSON.stringify(d.files()), createdAt: new Date(2000) })
  await Submission.create({ userId: a._id, problem: SLUG, clientId: uuid(), status: 'queued', pending: true, canvas: canvasWith(1), files: JSON.stringify(d.files()), createdAt: new Date(1000) })
  await queue.start()
  await until(async () => (await Submission.countDocuments({ status: 'done' })) === 2, 'both to be judged')
  assert.deepEqual(order, [1, 2])
})

// ---- Accepted marks the problem solved ----

// the reader's tick on a problem as stored, or null
const tickOf = async (userId, slug = SLUG) => Progress.findOne({ userId, kind: 'problem', slug }).lean()
// Submit once and wait for the row to end, as the page's polling does
const submitAndFinish = async (url, cookie) => {
  const { submission } = await (await submit(url, cookie)).json()
  return finished(url, cookie, submission.id)
}
// a runner that answers with the given verdicts in turn (the last repeats)
const verdictRunner = (...verdicts) => fakeRunner((req, n) => {
  const verdict = verdicts[Math.min(n, verdicts.length) - 1]
  const result = verdict === 'Accepted' ? acceptedResult() : { verdict, stage: 'run', message: null, passed: 2, total: 5, hiddenPassed: false, results: [], hints: [] }
  return { status: 'done', attempt: req.attempt, result }
})

// Intent: JUDGE.md 9.2: the first Accepted ticks the problem solved when the reader has no tick or an attempted one, and a wrong answer ticks nothing
test('the first Accepted ticks the problem solved (no tick, or attempted); another verdict ticks nothing', async (t) => {
  const { url } = await start(t, { runner: verdictRunner('Wrong Answer', 'Accepted') })
  const cookie = await signIn(url)
  const ada = await userOf('good')
  await submitAndFinish(url, cookie)
  assert.equal(await tickOf(ada._id), null, 'a Wrong Answer ticks nothing')
  await call(url, 'PUT', `/progress/problems/${SLUG}`, { cookie, body: { status: 'attempted' } })
  const done = await submitAndFinish(url, cookie)
  assert.equal(done.verdict, 'Accepted')
  const tick = await tickOf(ada._id)
  assert.equal(tick.status, 'solved')
  assert.equal(tick.at.getTime() >= Date.parse(done.createdAt), true)
})

// Intent: JUDGE.md 9.2: an Accepted is the convenience tick of a first solve, so a reader with no tick at all gets one.
test('an Accepted with no tick at all creates a solved one', async (t) => {
  const { url } = await start(t)
  const cookie = await signIn(url)
  const ada = await userOf('good')
  await submitAndFinish(url, cookie)
  assert.equal((await tickOf(ada._id)).status, 'solved')
})

// Intent: "solved" stays the reader's word: a tick they set by hand is not changed, and a later Accepted never re-ticks a problem they unticked
test('a hand-made solved tick is left alone, and a second Accepted never re-ticks an unticked problem', async (t) => {
  const { url } = await start(t, { limits: { perMinute: 100, perDay: 100 } })
  const cookie = await signIn(url)
  const ada = await userOf('good')
  const put = await (await call(url, 'PUT', `/progress/problems/${SLUG}`, { cookie, body: { status: 'solved' } })).json()
  await submitAndFinish(url, cookie)
  assert.equal((await tickOf(ada._id)).at.toISOString(), put.at, 'the reader\'s own tick, time and all, is untouched')
  // unticked: the Accepted mark stays, and the next Accepted does not tick again
  assert.equal((await call(url, 'DELETE', `/progress/problems/${SLUG}`, { cookie })).status, 204)
  await submitAndFinish(url, cookie)
  assert.equal(await tickOf(ada._id), null)
})

// Intent: the Accepted mark is its own record, read from the submissions: it shows in both progress reads, survives unticking, and is the earliest Accepted
test('GET /me/progress has an accepted map beside the ticks, and the problem read has acceptedAt; unticking removes neither', async (t) => {
  const { url } = await start(t, { limits: { perMinute: 100, perDay: 100 } })
  const cookie = await signIn(url)
  const before = await (await call(url, 'GET', '/progress', { cookie })).json()
  assert.deepEqual(before, { articles: {}, problems: {}, accepted: {}, solvedWithSolution: [], hldAccepted: {} })
  assert.deepEqual(await (await call(url, 'GET', `/progress/problems/${SLUG}`, { cookie })).json(), { status: null, acceptedAt: null, solvedWithSolution: false, hldAcceptedAt: null })
  const first = await submitAndFinish(url, cookie)
  const second = await submitAndFinish(url, cookie)
  const progress = await (await call(url, 'GET', '/progress', { cookie })).json()
  assert.deepEqual(Object.keys(progress.accepted), [SLUG])
  assert.equal(progress.accepted[SLUG], first.finishedAt, 'the time of the earliest Accepted')
  assert.notEqual(progress.accepted[SLUG], second.finishedAt)
  assert.equal(progress.problems[SLUG].status, 'solved')
  await call(url, 'DELETE', `/progress/problems/${SLUG}`, { cookie })
  const after = await (await call(url, 'GET', '/progress', { cookie })).json()
  assert.deepEqual(after.problems, {})
  assert.equal(after.accepted[SLUG], first.finishedAt)
  const one = await (await call(url, 'GET', `/progress/problems/${SLUG}`, { cookie })).json()
  assert.deepEqual(one, { status: null, acceptedAt: first.finishedAt, solvedWithSolution: false, hldAcceptedAt: first.finishedAt })
  // another reader has none of it
  const bob = await signIn(url, 'good-bob')
  assert.deepEqual(await (await call(url, 'GET', '/progress', { cookie: bob })).json(), { articles: {}, problems: {}, accepted: {}, solvedWithSolution: [], hldAccepted: {} })
})

// Intent: without a judge an app answers exactly what it always did, so no existing client sees a new field
test('an app built without a judge has no submission routes and the progress reads are unchanged', async () => {
  const url = await serveApp(servers)
  const cookie = await signIn(url)
  assert.equal((await submit(url, cookie)).status, 404)
  assert.deepEqual(await (await call(url, 'GET', '/progress', { cookie })).json(), { articles: {}, problems: {} })
  assert.deepEqual(await (await call(url, 'GET', `/progress/problems/${SLUG}`, { cookie })).json(), { status: null })
})

// ---- account deletion ----

// Intent: the reader's submissions (code and canvas) go with the account, queued or done, and a run in flight is cut off so it frees the runner
test('deleting the account deletes its submissions, frees the runner, and a late result ticks nothing', async (t) => {
  let aborted = false
  const g = gate()
  // WHY a second gate: the row turns `running` in the database a moment before the queue has the run registered as in flight (the claim's reply still has to come back
  // and the runner be called), so waiting for the row alone let the DELETE arrive first, when there was nothing to abort yet, and `aborted` stayed false (about one run in ten
  // under load). This opens when the runner has registered its abort, the moment a run in flight can be cut off, so the assertions below are about the deletion and not about a race
  const registered = gate()
  const runner = async (socketPath, request, opts) => {
    opts.register(() => { aborted = true; g.open({ status: 'error' }) })
    registered.open()
    return g.wait
  }
  const { url, queue } = await start(t, { runner })
  onAccountDeleted((userId) => queue.cancelUser(userId))
  const cookie = await signIn(url)
  const ada = await userOf('good')
  // another reader's finished submission, which must survive, and the deleted reader's own older one
  const bob = await User.create({ googleSub: 'bob', email: 'bob@example.com' })
  const finishedRow = (userId) => ({ userId, problem: SLUG, clientId: uuid(), status: 'done', canvas: '{}', files: '{}', verdict: 'Accepted', finishedAt: new Date(), createdAt: new Date(1) })
  await Submission.create([finishedRow(bob._id), finishedRow(ada._id)])
  await UserActivity.create([{ userId: bob._id, slot: new Date(0), submissions: 1, accepted: 1 }, { userId: ada._id, slot: new Date(0), submissions: 1, accepted: 1 }])
  await ProblemStat.create({ slug: SLUG, submissions: 2, accepted: 2 })
  const { submission } = await (await submit(url, cookie)).json()
  await until(async () => (await Submission.findById(submission.id).lean()).status === 'running', 'the run to start')
  await registered.wait
  const res = await call(url, 'DELETE', '', { cookie, body: { confirm: 'delete my account' } })
  assert.equal(res.status, 204)
  assert.equal(await Submission.countDocuments({ userId: ada._id }), 0)
  assert.equal(await Submission.countDocuments({ userId: bob._id }), 1, 'another reader\'s submission is not touched')
  assert.equal(aborted, true, 'the runner was told the reader is gone')
  assert.equal(await Progress.countDocuments({ userId: ada._id }), 0)
  assert.equal(await Workspace.countDocuments({ userId: ada._id }), 0)
  // the reader's activity counters go with the account, another reader's stay, and the anonymous per-problem totals are not user data
  assert.equal(await UserActivity.countDocuments({ userId: ada._id }), 0)
  assert.equal(await UserActivity.countDocuments({ userId: bob._id }), 1)
  assert.equal(await ProblemStat.countDocuments({ slug: SLUG }), 1)
})

// Intent: a run the account deletion cut off is dropped, not counted as a failed attempt: it is not handed to the runner again and it leaves no counter behind. This is the
// race the test above still met about one run in ten under load: the cut-off run was put back in the queue (its row was still there while the cleanup ran), handed over
// once more, ended as a Judge Error and counted in the heat map after the cleanup had already emptied the reader's counters. Here the cleanup of the submissions is held
// back, which is what a slow database does under load, so the queue always has time to try; the old queue fails this test every time, not one run in ten.
test('a run cut off by an account deletion is not retried and leaves no counter behind', async (t) => {
  let calls = 0
  const g = gate()
  const registered = gate()
  const runner = async (socketPath, request, opts) => {
    calls++
    opts.register(() => g.open({ status: 'error' }))
    registered.open()
    return g.wait
  }
  const { url, queue } = await start(t, { runner })
  onAccountDeleted((userId) => queue.cancelUser(userId))
  const cookie = await signIn(url)
  const ada = await userOf('good')
  await submit(url, cookie)
  await registered.wait
  // the cleanup of the submissions waits until the test lets it go; the other cleanups (the counters among them) run at once, as they do in a real deletion
  const hold = gate()
  const realDeleteMany = Submission.deleteMany.bind(Submission)
  t.mock.method(Submission, 'deleteMany', async (...args) => { await hold.wait; return realDeleteMany(...args) })
  const deleting = call(url, 'DELETE', '', { cookie, body: { confirm: 'delete my account' } })
  // a fixed wait is the only way to see that nothing happens: a queue that retried the run would have done it within a few milliseconds (busyRetryMs and failedRetryMs
  // are 20 and 0 here), and 300 ms is far more than that on any machine
  await new Promise((r) => setTimeout(r, 300))
  hold.open()
  assert.equal((await deleting).status, 204)
  assert.equal(calls, 1, 'the cut-off run was not handed to the runner again')
  assert.equal(await Submission.countDocuments({ userId: ada._id }), 0)
  assert.equal(await UserActivity.countDocuments({ userId: ada._id }), 0, 'a cut-off run counted nothing in the reader\'s heat map')
  assert.equal(await ProblemStat.countDocuments({ slug: SLUG }), 0, 'and nothing in the problem\'s totals')
})

// Intent: a Submit that passed sign-in just before the account was deleted does not leave a row behind
test('a Submit that lands after the account is gone removes its own row and says signed out', async (t) => {
  const { url } = await start(t)
  const cookie = await signIn(url)
  const ada = await userOf('good')
  const realCreate = Submission.create.bind(Submission)
  t.mock.method(Submission, 'create', async (doc) => {
    const row = await realCreate(doc)
    await User.deleteOne({ _id: ada._id })
    return row
  })
  const res = await submit(url, cookie)
  assert.equal(res.status, 401)
  assert.equal(await Submission.countDocuments({}), 0)
})

// ---- the real runner: the job crosses the socket and a worker judges it ----

// Intent: the job shape between the API and the runner is proved end to end: the real queue, the real socket, a real worker and the real judge, Accepted for the
// reference design, and the redaction holding on what the real judge returns for a hidden failure
test('end to end on a real runner: the reference design is Accepted, and a hidden failure shows only its title', { timeout: 120000 }, async (t) => {
  const socketPath = path.join(fs.mkdtempSync(path.join(os.tmpdir(), 'katta-e2e-')), 'sock')
  const pool = new WorkerPool()
  const runnerServer = createRunnerServer({ socketPath, pool })
  await runnerServer.listen()
  t.after(async () => { pool.close(); await runnerServer.close() })
  const { callRunner } = require('../services/runnerClient')
  const { url } = await start(t, { runner: callRunner, queueOptions: { instances: [socketPath] }, limits: { perMinute: 100, perDay: 100 } })
  const cookie = await signIn(url)

  const ok = await (await submit(url, cookie)).json()
  const accepted = await until(async () => { const s = (await (await getOne(url, cookie, ok.submission.id)).json()).submission; return s.status === 'done' && s }, 'the real run', 100000)
  assert.equal(accepted.verdict, 'Accepted')
  assert.equal(accepted.passed, 5)
  assert.equal(accepted.hiddenPassed, true)
  assert.equal(accepted.scale.bands, true)
  assert.ok(accepted.score.headroom >= 2)
  assert.ok(!JSON.stringify(accepted).includes('"ms"'))
  const row = await Submission.findById(ok.submission.id).lean()
  assert.ok(row.ms > 0, 'the run time is stored for us')
  assert.equal((await tickOf((await userOf('good'))._id)).status, 'solved')

  // the hidden test "survives-restart" places an order for c9; this code fails it, and logs and raises with the input in the message
  const code = d.SOURCES['order_service.py'].replace('    seen = orders', '    if customer_id == "c9":\n        log("SECRET-LOG", customer_id)\n        raise ValueError("SECRET-INPUT " + customer_id)\n    seen = orders').replace('from katta import db,', 'from katta import log, db,')
  const bad = await (await submit(url, cookie, body({ files: d.files({ 'order_service.py': code }) }))).json()
  const wrong = await until(async () => { const s = (await (await getOne(url, cookie, bad.submission.id)).json()).submission; return s.status === 'done' && s }, 'the second real run', 100000)
  assert.equal(wrong.verdict, 'Wrong Answer')
  assert.deepEqual(wrong.failed, { id: 'survives-restart', title: 'An order survives a restart of the services', hidden: true, group: 'problem' })
  assert.ok(!JSON.stringify({ ...wrong, files: undefined }).includes('SECRET'), 'nothing of the hidden input')
  assert.equal(wrong.passed, 5, 'passed counts visible tests only')
  assert.equal(wrong.hiddenPassed, false)
})

// ---- the API's side of the runner's socket ----

// a socket server that does what the test says with each connection, so the client's three ways of failing and its one way of succeeding are each seen
const listen = async (t, onConnection) => {
  const socketPath = path.join(fs.mkdtempSync(path.join(os.tmpdir(), 'katta-sock-')), 'sock')
  const server = require('node:net').createServer({ allowHalfOpen: true }, onConnection)
  await new Promise((resolve) => server.listen(socketPath, resolve))
  t.after(() => server.close())
  return socketPath
}

// Intent: the client sends one frame and reads one frame, and tells a runner that is gone, cut off or silent from one that answered
test('callRunner reads one answer frame, and rejects on a missing socket, a cut-off answer, a hung runner and an abort', async (t) => {
  const { callRunner } = require('../services/runnerClient')
  const { frame } = require('../judge/runner/frame')
  const answered = await listen(t, (sock) => {
    let got = Buffer.alloc(0)
    sock.on('data', (c) => {
      got = Buffer.concat([got, c])
      if (got.length >= 4 && got.length >= 4 + got.readUInt32BE(0)) sock.end(frame({ status: 'done', attempt: JSON.parse(got.subarray(4).toString()).attempt, result: { verdict: 'Accepted' } }))
    })
  })
  assert.deepEqual(await callRunner(answered, { attempt: 'a1', job: { x: 1 } }, { timeoutMs: 2000 }), { status: 'done', attempt: 'a1', result: { verdict: 'Accepted' } })

  await assert.rejects(() => callRunner(path.join(os.tmpdir(), 'katta-no-such-socket'), { attempt: 'a' }, { timeoutMs: 2000 }), /ENOENT|ECONNREFUSED/)
  const cutOff = await listen(t, (sock) => { sock.on('data', () => sock.end(Buffer.from([0, 0, 0, 50, 123]))) })
  await assert.rejects(() => callRunner(cutOff, { attempt: 'a' }, { timeoutMs: 2000 }), /runner_closed/)
  const silent = await listen(t, () => {})
  await assert.rejects(() => callRunner(silent, { attempt: 'a' }, { timeoutMs: 100 }), /runner_timeout/)
  let abort
  const pending = callRunner(silent, { attempt: 'a' }, { timeoutMs: 5000, register: (fn) => { abort = fn } })
  abort()
  await assert.rejects(() => pending, /runner_aborted/)
})

// ---- the quota counter ----

// Intent: the counter looks without counting and counts without looking, in a fixed window: this is what lets a refused or retried Submit cost nothing
test('createQuota: check never counts, record does, and the window resets', () => {
  const { createQuota } = require('../middleware/rateLimit')
  let t = 1000
  const q = createQuota({ limit: 2, windowMs: 1000, now: () => t })
  for (let i = 0; i < 5; i++) assert.equal(q.check('a'), 0, 'looking costs nothing')
  q.record('a')
  assert.equal(q.check('a'), 0)
  q.record('a')
  assert.equal(q.check('a'), 1, 'the wait is whole seconds, at least 1')
  assert.equal(q.check('b'), 0, 'keys are separate')
  t += 1000
  assert.equal(q.check('a'), 0, 'a new window')
  q.record('a')
  assert.equal(q.check('a'), 0)
})

// ---- the counters behind the acceptance column and the heat map (services/finalStats.js) ----

// the reader's counters summed over every slot, so a test states totals and not which 15-minute slot the clock put them in
const activityTotals = async (userId) => {
  const [t] = await UserActivity.aggregate([{ $match: { userId } }, { $group: { _id: null, submissions: { $sum: '$submissions' }, accepted: { $sum: '$accepted' }, unjudged: { $sum: '$unjudged' } } }])
  return t ? { submissions: t.submissions, accepted: t.accepted, unjudged: t.unjudged } : { submissions: 0, accepted: 0, unjudged: 0 }
}
// the problem's counters (JUDGE.md 9.2), or null before any submission ended
const problemTotals = async (slug = SLUG) => {
  const s = await ProblemStat.findOne({ slug }).lean()
  return s ? { submissions: s.submissions, accepted: s.accepted } : null
}
// WHY a wait: the row turns `done` first and its counters are written right after (services/judgeQueue.js finish, counted only by the write that ended the row), and the page
// polls the row, so a test that reads the counters the moment `finished` returns can come in between the two writes, which under load it does (the "Judge Error and
// Judge Timeout" test failed about one run in fifteen). This waits for the counters to reach the stated figures, then asserts them, so a wrong figure still fails with its diff
const countersAre = async (read, want) => {
  await until(async () => { try { assert.deepEqual(await read(), want); return true } catch { return false } }, 'the counters to be written').catch(() => {})
  assert.deepEqual(await read(), want)
}

// Intent: each final verdict bumps both counters exactly once, and an Accepted bumps accepted too; nothing counts before the verdict is final
test('a final verdict counts once on the problem and on the reader, and a running submission counts nothing', async (t) => {
  const g = gate()
  let n = 0
  const runner = fakeRunner((req) => {
    n += 1
    return n === 1 ? { status: 'done', attempt: req.attempt, result: { verdict: 'Wrong Answer', stage: 'run', message: null, passed: 2, total: 5, hiddenPassed: false, results: [], hints: [] } } : g.wait.then(() => ({ status: 'done', attempt: req.attempt, result: acceptedResult() }))
  })
  const { url } = await start(t, { runner })
  const cookie = await signIn(url)
  const ada = await userOf('good')
  const first = await (await submit(url, cookie)).json()
  await finished(url, cookie, first.submission.id)
  await countersAre(problemTotals, { submissions: 1, accepted: 0 })
  await countersAre(() => activityTotals(ada._id), { submissions: 1, accepted: 0, unjudged: 0 })
  // the second is held on the runner: running is not final, so nothing moves yet
  const second = await (await submit(url, cookie)).json()
  await until(() => runner.calls.length === 2, 'the second hand-over')
  assert.deepEqual(await problemTotals(), { submissions: 1, accepted: 0 })
  g.open()
  await finished(url, cookie, second.submission.id)
  await countersAre(problemTotals, { submissions: 2, accepted: 1 })
  await countersAre(() => activityTotals(ada._id), { submissions: 2, accepted: 1, unjudged: 0 })
})

// Intent: a client retry of the same Submit (same clientId), before or after the verdict, is the same row, so it can never count twice
test('retrying a Submit with the same clientId does not count it twice', async (t) => {
  const { url } = await start(t)
  const cookie = await signIn(url)
  const ada = await userOf('good')
  const b = body()
  const { submission } = await (await submit(url, cookie, b)).json()
  await finished(url, cookie, submission.id)
  await submit(url, cookie, b)
  await submit(url, cookie, b)
  await new Promise((r) => setTimeout(r, 60))
  assert.deepEqual(await problemTotals(), { submissions: 1, accepted: 1 })
  assert.deepEqual(await activityTotals(ada._id), { submissions: 1, accepted: 1, unjudged: 0 })
})

// Intent: a stale answer of an older hand-over matches nothing, so it must not count either; only the answer that really ends the row does
test('a late result of an older attempt counts nothing', async (t) => {
  const g = gate()
  const runner = fakeRunner((req, n) => (n === 1 ? g.wait.then(() => ({ status: 'done', attempt: req.attempt, result: acceptedResult() })) : new Promise(() => {})))
  const { url, queue } = await start(t, { runner, queueOptions: { instances: ['s1', 's2'] } })
  const cookie = await signIn(url)
  const { submission } = await (await submit(url, cookie)).json()
  await until(() => runner.calls.length === 1, 'the first hand-over')
  await Submission.updateOne({ _id: submission.id }, { $set: { leaseUntil: new Date(Date.now() - 1) } })
  await queue.sweep()
  await until(() => runner.calls.length === 2, 'the second hand-over')
  g.open()
  await new Promise((r) => setTimeout(r, 100))
  assert.equal(await problemTotals(), null)
  assert.equal(await UserActivity.countDocuments({}), 0)
})

// Intent: the judge failing is a final verdict the reader sees (so it is on the heat map) but says nothing about their design, so it never moves a problem's rate or the reader's
test('Judge Error and Judge Timeout show on the map but not in any rate', async (t) => {
  const failing = fakeRunner(() => { throw new Error('connect ECONNREFUSED') })
  const { url } = await start(t, { runner: failing })
  const cookie = await signIn(url)
  const ada = await userOf('good')
  const { submission } = await (await submit(url, cookie)).json()
  await finished(url, cookie, submission.id)
  await countersAre(() => activityTotals(ada._id), { submissions: 1, accepted: 0, unjudged: 1 })
  assert.equal(await problemTotals(), null)
  // a Judge Timeout from the runner is stored as that verdict and treated the same
  const timeout = await start(t, { runner: verdictRunner('Judge Timeout') })
  const cookie2 = await signIn(timeout.url, 'good-bob')
  const bob = await userOf('good-bob')
  const second = await (await submit(timeout.url, cookie2)).json()
  await finished(timeout.url, cookie2, second.submission.id)
  await countersAre(() => activityTotals(bob._id), { submissions: 1, accepted: 0, unjudged: 1 })
  assert.equal(await problemTotals(), null)
})

// Intent: the watchdog's Judge Error (a runner that never answers) is a final verdict too and counts once, even if the watchdog sees the row twice
test('the watchdog ending a row as Judge Error counts it once', async (t) => {
  const { queue } = await start(t, { runner: fakeRunner(() => new Promise(() => {})) })
  const a = await User.create({ googleSub: 'wd', email: 'wd@example.com' })
  const running = { userId: a._id, problem: SLUG, clientId: uuid(), status: 'running', pending: true, attempt: 'x', attempts: 1, handedBy: 'other', leaseUntil: new Date(Date.now() - 1000), canvas: '{}', files: '{}', createdAt: new Date() }
  await Submission.create(running)
  assert.equal(await queue.sweep(), 1)
  assert.equal(await queue.sweep(), 0)
  assert.deepEqual(await activityTotals(a._id), { submissions: 1, accepted: 0, unjudged: 1 })
})

// Intent: a failure of the counters must never fail or undo the verdict the reader is waiting for; it is logged by error name only
test('a failing counter write is logged by name and the verdict still lands', async (t) => {
  const { recordFinal } = require('../services/finalStats')
  const lines = []
  const original = UserActivity.updateOne
  UserActivity.updateOne = () => Promise.reject(Object.assign(new Error('secret detail'), { name: 'MongoServerError' }))
  try {
    await recordFinal({ userId: new (require('mongoose').Types.ObjectId)(), problem: SLUG, createdAt: new Date() }, 'Accepted', (m) => lines.push(m))
  } finally {
    UserActivity.updateOne = original
  }
  assert.deepEqual(lines, ['Recording submission stats failed: MongoServerError'])
})

// ---- solved with the solution (the honest mark) ----

// the same Submit as submitAndFinish, with the flag the page sets after "Copy to Canvas"
const submitFromSolution = async (url, cookie, fromSolution = true) => {
  const { submission } = await (await submit(url, cookie, body({ fromSolution }))).json()
  return finished(url, cookie, submission.id)
}
// the reader's activity as the page reads it
const activityDay = async (url, cookie) => (await call(url, 'GET', '/activity', { cookie })).json()
// the reader's profile stats as the page reads them
const profile = async (url, cookie) => (await call(url, 'GET', '/profile-stats', { cookie })).json()

// Intent: the server marks a submission equal to the served solution as solution-assisted even when the page sent no flag (the page's flag is browser-only), and a changed design is not
test('a submission equal to the served solution is stored as fromSolution without the flag; an edited one is not', async (t) => {
  const solutionStore = { bySlug: new Map([[SLUG, { data: { canvas: d.canvas(), files: d.files() } }]]) }
  const { url } = await start(t, { solutionStore })
  const cookie = await signIn(url, 'good-solsame')
  const user = await userOf('good-solsame')
  await submit(url, cookie, body())
  assert.equal((await Submission.findOne({ userId: user._id })).fromSolution, true)
  await Submission.deleteMany({ userId: user._id })
  const edited = d.files()
  const first = Object.keys(edited.files)[0]
  edited.files[first] += '\n# mine'
  await submit(url, cookie, body({ files: edited }))
  assert.equal((await Submission.findOne({ userId: user._id })).fromSolution, false)
})

// Intent: the flag is the reader's honesty mark, so a wrong kind of value is a page bug and is refused instead of quietly stored as "no"; absent means no
test('Submit takes fromSolution as a boolean (absent is false), stores it as sent, and refuses any other kind of value', async (t) => {
  const { url } = await start(t, { limits: { perMinute: 100, perDay: 100 } })
  const cookie = await signIn(url)
  for (const bad of ['yes', 1, null, {}]) {
    const res = await submit(url, cookie, body({ fromSolution: bad }))
    assert.equal(res.status, 400, JSON.stringify(bad))
    assert.match((await res.json()).error, /fromSolution/)
  }
  assert.equal(await Submission.countDocuments({}), 0, 'a refused request inserts nothing')
  const plain = await (await submit(url, cookie)).json()
  await finished(url, cookie, plain.submission.id)
  const flagged = await (await submit(url, cookie, body({ fromSolution: true }))).json()
  await finished(url, cookie, flagged.submission.id)
  const rows = await Submission.find({}).sort({ createdAt: 1 }).lean()
  assert.deepEqual(rows.map((r) => r.fromSolution), [false, true])
})

// Intent: an Accepted of a copied solution is real but not clean: it is marked on the row, the list and the one-submission read, leaves no Solved tick, and the problem
// read and the progress list say it was solved with the solution
test('an Accepted with fromSolution is solvedWithSolution: marked on the submission, no Solved tick, and the progress reads say so', async (t) => {
  const { url } = await start(t, { limits: { perMinute: 100, perDay: 100 } })
  const cookie = await signIn(url)
  const ada = await userOf('good')
  const done = await submitFromSolution(url, cookie)
  assert.equal(done.verdict, 'Accepted')
  assert.equal(done.solvedWithSolution, true)
  assert.equal((await (await list(url, cookie)).json()).submissions[0].solvedWithSolution, true)
  assert.equal(await tickOf(ada._id), null, 'not a clean solve, so no Solved tick')
  const one = await (await call(url, 'GET', `/progress/problems/${SLUG}`, { cookie })).json()
  assert.equal(one.solvedWithSolution, true)
  assert.ok(one.acceptedAt, 'it is still an Accepted and has its time')
  const progress = await (await call(url, 'GET', '/progress', { cookie })).json()
  assert.deepEqual(progress.solvedWithSolution, [SLUG])
  assert.ok(progress.accepted[SLUG])
})

// Intent: a clean Accepted is untouched by the new rule, and a clean one after an assisted one is the first real solve: it ticks, and the mark turns clean
test('a clean Accepted ticks Solved and is not solvedWithSolution; after an assisted one it ticks and clears the mark', async (t) => {
  const { url } = await start(t, { limits: { perMinute: 100, perDay: 100 } })
  const cookie = await signIn(url)
  const ada = await userOf('good')
  const assisted = await submitFromSolution(url, cookie)
  assert.equal(assisted.solvedWithSolution, true)
  assert.equal(await tickOf(ada._id), null)
  const clean = await submitFromSolution(url, cookie, false)
  assert.equal(clean.solvedWithSolution, false)
  assert.equal((await tickOf(ada._id)).status, 'solved')
  const one = await (await call(url, 'GET', `/progress/problems/${SLUG}`, { cookie })).json()
  assert.equal(one.solvedWithSolution, false, 'the best the reader has done is a clean solve')
  assert.equal(one.acceptedAt, clean.finishedAt, 'and its time is the clean solve, not the assisted one before it')
  assert.notEqual(assisted.finishedAt, clean.finishedAt)
  assert.deepEqual((await (await call(url, 'GET', '/progress', { cookie })).json()).solvedWithSolution, [])
})

// Intent: the counters. An assisted Accepted is counted apart (assisted), so it is not an active day, not in a streak, not in the acceptance rate of the reader or of the
// problem, not a solved problem on the profile and not in "recent"; a failed attempt that started from the solution is an ordinary attempt
test('an assisted Accepted is left out of streaks, rates, solved counts and recent; a failed attempt from the solution counts as usual', async (t) => {
  const runner = verdictRunner('Accepted', 'Wrong Answer')
  const { url } = await start(t, { runner, limits: { perMinute: 100, perDay: 100 } })
  const cookie = await signIn(url)
  const ada = await userOf('good')
  await submitFromSolution(url, cookie)
  let map = await activityDay(url, cookie)
  assert.deepEqual(map.days, [], 'a day with only an assisted solve is not an active day')
  assert.deepEqual(map.totals, { submissions: 0, activeDays: 0, maxStreak: 0, currentStreak: 0 })
  const counters = await UserActivity.find({ userId: ada._id }).lean()
  assert.deepEqual(counters.map((c) => [c.submissions, c.accepted, c.assisted]), [[0, 0, 1]])
  assert.equal(await ProblemStat.countDocuments({}), 0, 'the problem acceptance rate never sees it')
  let p = await profile(url, cookie)
  assert.equal(p.solved.all.solved, 0)
  assert.equal(p.attempting, 1, 'worked on, not solved cleanly')
  assert.deepEqual(p.recent, [])
  assert.deepEqual(p.acceptance, { accepted: 0, submissions: 0, rate: null })

  await submitFromSolution(url, cookie)
  map = await activityDay(url, cookie)
  assert.equal(map.totals.submissions, 1, 'the failed attempt is an ordinary submission')
  assert.equal(map.totals.activeDays, 1)
  assert.equal(map.totals.currentStreak, 1)
  const stat = await ProblemStat.findOne({ slug: SLUG }).lean()
  assert.deepEqual([stat.submissions, stat.accepted], [1, 0])
})

// Intent: a repair must not undo the rule: the backfill rebuilds the same counters the live path wrote, so an assisted Accepted does not come back as an active day
test('the backfill counts an assisted Accepted as assisted, exactly as the live path does', async (t) => {
  const { backfillStats } = require('../services/statsBackfill')
  const { url } = await start(t, { limits: { perMinute: 100, perDay: 100 } })
  const cookie = await signIn(url)
  const ada = await userOf('good')
  await submitFromSolution(url, cookie)
  const live = await UserActivity.find({ userId: ada._id }).lean()
  await UserActivity.deleteMany({})
  await ProblemStat.deleteMany({})
  await backfillStats()
  const rebuilt = await UserActivity.find({ userId: ada._id }).lean()
  assert.deepEqual(rebuilt.map((c) => [c.submissions, c.accepted, c.unjudged, c.assisted]), live.map((c) => [c.submissions, c.accepted, c.unjudged, c.assisted]))
  assert.equal(await ProblemStat.countDocuments({}), 0)
})

// Intent: trimming must not turn a clean mark back into "with solution": the earliest Accepted and the earliest clean Accepted are both kept
test('trimming past 50 rows keeps the earliest Accepted and the earliest clean Accepted', async (t) => {
  const { url } = await start(t, { limits: { perMinute: 100, perDay: 100 } })
  const cookie = await signIn(url)
  const ada = await userOf('good')
  const at = (n) => new Date(Date.UTC(2026, 0, 1, 0, n))
  const mk = (n, extra) => ({ userId: ada._id, problem: SLUG, clientId: crypto.randomUUID(), status: 'done', canvas: '{}', files: '{}', createdAt: at(n), finishedAt: at(n), ...extra })
  await Submission.insertMany([
    mk(0, { verdict: 'Accepted', fromSolution: true, solvedWithSolution: true }),
    mk(1, { verdict: 'Accepted' }),
    ...Array.from({ length: 48 }, (_, i) => mk(i + 2, { verdict: 'Wrong Answer' })),
  ])
  const { submission } = await (await submit(url, cookie)).json()
  await finished(url, cookie, submission.id)
  const rows = await Submission.find({ userId: ada._id, problem: SLUG }).sort({ createdAt: 1 }).lean()
  assert.equal(rows.length, 50)
  assert.equal(rows[0].solvedWithSolution, true, 'the earliest Accepted is kept')
  assert.equal(rows[1].verdict, 'Accepted', 'so is the earliest clean one')
  assert.ok(rows[1].solvedWithSolution !== true)
})

// ---- the phase: which button the reader pressed (JUDGE.md 5.7, 10) ----

// Intent: the page says hld or lld, anything else is refused before any validation or quota, and the word is stored, handed to the runner and read back
test('Submit takes an optional phase (hld or lld), refuses any other value, stores it, sends it to the runner and returns it in both reads', async (t) => {
  const runner = fakeRunner((req) => ({ status: 'done', attempt: req.attempt, result: { ...acceptedResult(), verdict: 'Design Accepted' } }))
  const { url } = await start(t, { runner, limits: { perMinute: 100, perDay: 100 } })
  const cookie = await signIn(url)
  for (const bad of ['HLD', 'code', 1, null, {}]) {
    const res = await submit(url, cookie, body({ phase: bad }))
    assert.equal(res.status, 400, JSON.stringify(bad))
    assert.match((await res.json()).error, /phase/)
  }
  assert.equal(await Submission.countDocuments({}), 0, 'a refused request inserts nothing')
  const hld = await (await submit(url, cookie, body({ phase: 'hld' }))).json()
  const one = await finished(url, cookie, hld.submission.id)
  assert.equal(one.phase, 'hld')
  const lld = await (await submit(url, cookie, body({ phase: 'lld' }))).json()
  await finished(url, cookie, lld.submission.id)
  const old = await (await submit(url, cookie)).json()
  const oldOne = await finished(url, cookie, old.submission.id)
  assert.equal(oldOne.phase, null, 'no phase sent, none stored: the old guess')
  assert.deepEqual(runner.calls.map((c) => c.request.job.phase), ['hld', 'lld', undefined])
  assert.deepEqual((await (await list(url, cookie)).json()).submissions.map((r) => r.phase).reverse(), ['hld', 'lld', null])
  assert.deepEqual((await Submission.find({}).sort({ createdAt: 1 }).lean()).map((r) => r.phase), ['hld', 'lld', undefined])
})

// Intent: the replay rule of JUDGE.md 6.1 does not care about the phase: a known clientId answers with the first submission, whatever phase the retry carries
test('a replayed clientId returns the first submission whatever phase the retry carries', async (t) => {
  const { url } = await start(t, { limits: { perMinute: 100, perDay: 100 } })
  const cookie = await signIn(url)
  const b = body({ phase: 'hld' })
  const first = await (await submit(url, cookie, b)).json()
  const again = await submit(url, cookie, { ...b, phase: 'lld' })
  assert.equal(again.status, 202)
  assert.equal((await again.json()).submission.id, first.submission.id)
  assert.equal(await Submission.countDocuments({}), 1)
})

// Intent: hldAcceptedAt is the time of the earliest Design Accepted or Accepted, from the submissions like acceptedAt; a failed design does not set it and acceptedAt stays code only
test('hldAcceptedAt is set by Design Accepted and by Accepted, not by a failed one, and acceptedAt and the solved list do not move for a design pass', async (t) => {
  const { url } = await start(t)
  const cookie = await signIn(url)
  const ada = await userOf('good')
  const seed = (n, extra) => Submission.create({ userId: ada._id, problem: SLUG, clientId: uuid(), status: 'done', canvas: '{}', files: '{}', createdAt: new Date(2026, 0, n), finishedAt: new Date(2026, 0, n), ...extra })
  const read = async () => ({
    one: await (await call(url, 'GET', `/progress/problems/${SLUG}`, { cookie })).json(),
    all: await (await call(url, 'GET', '/progress', { cookie })).json(),
  })
  let r = await read()
  assert.equal(r.one.hldAcceptedAt, null)
  assert.deepEqual(r.all.hldAccepted, {})
  await seed(1, { verdict: "Doesn't Scale", phase: 'hld' })
  await seed(2, { verdict: 'Design Error', phase: 'hld' })
  r = await read()
  assert.equal(r.one.hldAcceptedAt, null, 'a failed design is not a mark')
  assert.deepEqual(r.all.hldAccepted, {})
  await seed(5, { verdict: 'Design Accepted', phase: 'hld' })
  r = await read()
  assert.equal(r.one.hldAcceptedAt, new Date(2026, 0, 5).toISOString())
  assert.deepEqual(r.all.hldAccepted, { [SLUG]: new Date(2026, 0, 5).toISOString() })
  assert.equal(r.one.acceptedAt, null, 'acceptedAt is code Accepted only')
  assert.deepEqual(r.all.accepted, {})
  assert.deepEqual(r.all.solvedWithSolution, [])
  await seed(3, { verdict: 'Accepted', phase: 'lld' })
  r = await read()
  assert.equal(r.one.hldAcceptedAt, new Date(2026, 0, 3).toISOString(), 'an earlier Accepted is the earliest pass of the design too')
  assert.equal(r.one.acceptedAt, new Date(2026, 0, 3).toISOString())
})
