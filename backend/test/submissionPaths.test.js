// tests: the submission reads and writes that test/submissions.test.js reaches only through the happy path (a bad id, a row that vanishes between two reads, a failed trim,
// the two lost insert races). They pin today's answers so the move of the queries into repositories/submissionRepo.js can be checked against them.
const { test, after } = require('node:test')
const assert = require('node:assert/strict')
const crypto = require('node:crypto')
const fs = require('node:fs')
const os = require('node:os')
const path = require('node:path')
const User = require('../models/User')
const Submission = require('../models/Submission')
const { loadJudges } = require('../services/judgeStore')
const { createJudgeQueue } = require('../services/judgeQueue')
const { useDatabase, serveApp, signIn, call, problemStore, componentStore } = require('./helpers')
const d = require('./fixtures/ordersDesign')

const servers = useDatabase()
const SLUG = 'order-status-updates'

// one judge file for the problem, so the submission routes exist; removed when the file's tests end
const judgesDir = fs.mkdtempSync(path.join(os.tmpdir(), 'katta-subpaths-'))
fs.writeFileSync(path.join(judgesDir, `${SLUG}.json`), JSON.stringify({ ...d.judge(), slug: SLUG }))
const judgeStore = loadJudges(judgesDir, problemStore)
after(() => fs.rmSync(judgesDir, { recursive: true, force: true }))

// a runner that never answers in time: these tests look at the rows around a submission, so it stays `running` and the test needs no result
const hungRunner = () => new Promise(() => {})
// a server with a queue on that runner; queue.stop() cuts it off when the test ends so no timer outlives it
const start = async (t) => {
  const queue = createJudgeQueue({ instances: ['sock-1'], judgeStore, lookup: componentStore.lookup, runner: hungRunner, log: () => {} })
  t.after(() => queue.stop())
  return serveApp(servers, { judgeStore, submissionQueue: queue, submitLimits: { perMinute: 100, perDay: 100 } })
}
// a fresh clientId each time, so two submits are never mistaken for one retried request
const body = (extra = {}) => ({ canvas: d.canvas(), files: d.files(), clientId: crypto.randomUUID(), ...extra })
// the two HTTP calls every test here makes, written once so each test shows only what it checks
const submit = (url, cookie, b = body()) => call(url, 'POST', `/problems/${SLUG}/submissions`, { cookie, body: b })
const getOne = (url, cookie, id) => call(url, 'GET', `/problems/${SLUG}/submissions/${id}`, { cookie })
// swaps a model function for a test and gives it back, so one stub never leaks into the next test
const stub = (t, model, name, fn) => {
  const original = model[name]
  model[name] = fn
  t.after(() => { model[name] = original })
  return original.bind(model)
}

// Intent: an id that is not a Mongo ObjectId is a plain 404 and never reaches the database (where it would be a CastError and a 500)
test('GET one with an id that is not an ObjectId is 404 and asks the database nothing', async (t) => {
  const url = await start(t)
  const cookie = await signIn(url)
  let asked = 0
  const real = stub(t, Submission, 'findOne', (...a) => { asked++; return real(...a) })
  const res = await getOne(url, cookie, 'not-an-id')
  assert.equal(res.status, 404)
  assert.deepEqual(await res.json(), { error: 'Submission not found' })
  assert.equal(asked, 0)
})

// Intent: a done row deleted between the small read and the big one (an account deletion, or trimming) is a 404, not a half answer or a 500
test('GET one of a done row that disappears before its body is read is 404', async (t) => {
  const url = await start(t)
  const cookie = await signIn(url)
  const user = await User.findOne({}).lean()
  const row = await Submission.create({ userId: user._id, problem: SLUG, clientId: crypto.randomUUID(), status: 'done', verdict: 'Accepted', passed: 1, total: 1, hiddenPassed: true, canvas: '{}', files: '{}', result: '{}', createdAt: new Date(), finishedAt: new Date() })
  stub(t, Submission, 'findById', () => ({ lean: async () => null }))
  const res = await getOne(url, cookie, String(row._id))
  assert.equal(res.status, 404)
  assert.deepEqual(await res.json(), { error: 'Submission not found' })
})

// Intent: the history limit is housekeeping; when it fails the accepted submission is still 202 and only the error's name is logged
test('a failing trim is logged by name and the Submit is still 202', async (t) => {
  const url = await start(t)
  const cookie = await signIn(url)
  const user = await User.findOne({}).lean()
  const real = stub(t, Submission, 'countDocuments', (filter, ...a) => (filter && filter.problem === SLUG && filter.userId ? Promise.reject(Object.assign(new Error('secret detail'), { name: 'MongoServerError' })) : real(filter, ...a)))
  const lines = []
  const err = console.error
  console.error = (m) => lines.push(m)
  t.after(() => { console.error = err })
  const res = await submit(url, cookie)
  assert.equal(res.status, 202)
  assert.deepEqual(lines, ['Trimming submissions failed: MongoServerError'])
  // find, not countDocuments: that one is still stubbed to fail
  assert.equal((await Submission.find({ userId: user._id, problem: SLUG }).lean()).length, 1)
})

// Intent: a retry that raced the first request and lost the (userId, clientId) index gets the first row's id, and a lost race on the pending index is the pending 429
test('a lost insert race is the first request\'s id for the same clientId, and submission_pending for the pending index', async (t) => {
  const url = await start(t)
  const cookie = await signIn(url)
  const user = await User.findOne({}).lean()
  const first = body()
  const created = await (await submit(url, cookie, first)).json()
  // the read-first checks are stepped over, so only the unique-index branch is reached: the insert reports the duplicate the way MongoDB does
  const realFindOne = Submission.findOne.bind(Submission)
  let hide = true
  stub(t, Submission, 'findOne', (filter, ...a) => (hide && filter && filter.clientId ? (hide = false, { lean: async () => null }) : realFindOne(filter, ...a)))
  stub(t, Submission, 'create', async () => { throw Object.assign(new Error('dup'), { code: 11000, keyPattern: { userId: 1, clientId: 1 } }) })
  stub(t, Submission, 'exists', async () => null)
  const raced = await submit(url, cookie, first)
  assert.equal(raced.status, 202)
  assert.equal((await raced.json()).submission.id, created.submission.id)
  const pending = await submit(url, cookie, body())
  assert.equal(pending.status, 429)
  assert.equal(pending.headers.get('retry-after'), '5')
  assert.deepEqual(await pending.json(), { error: 'submission_pending' })
  assert.equal(await Submission.countDocuments({ userId: user._id }), 1)
})
