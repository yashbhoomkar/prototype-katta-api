// tests: the old judge's stored submissions, read only: GET /v1/me/problems/:slug/submissions and .../:id, the marks they leave in the progress reads, and that
// nothing can be submitted to them any more. Rows are written by hand, as the old judge left them in the database.
const { test } = require('node:test')
const assert = require('node:assert/strict')
const crypto = require('node:crypto')
const User = require('../models/User')
const Submission = require('../models/Submission')
const { useDatabase, serveApp, signIn, call } = require('./helpers')

const servers = useDatabase()
const SLUG = 'order-status-updates'
const OTHER = 'restaurant-search'

// the signed-in user's row, so a seeded submission belongs to them
const userOf = (credential) => User.findOne({ email: `${credential}@example.com` }).lean()
// a finished row as the old judge stored it: canvas, files and result as JSON text, and the run time that readers never see
const row = (userId, i, extra = {}) => ({
  userId, problem: SLUG, clientId: crypto.randomUUID(), status: 'done', verdict: 'Wrong Answer', passed: 2, total: 5, hiddenPassed: false,
  canvas: '{"nodes":[]}', files: '{"language":"python","files":{"orders.py":"x = 1\\n"},"notes":{}}', result: '{"results":[],"hints":[]}', ms: 7,
  createdAt: new Date(Date.UTC(2026, 11, 1, 0, 0, i)), finishedAt: new Date(Date.UTC(2026, 11, 1, 0, 0, i, 500)), ...extra,
})
// the two reads as a page calls them
const list = (url, cookie, slug = SLUG) => call(url, 'GET', `/problems/${slug}/submissions`, { cookie })
const getOne = (url, cookie, id, slug = SLUG) => call(url, 'GET', `/problems/${slug}/submissions/${id}`, { cookie })

// Intent: the history is the reader's own code, so it needs a session and is never cached
test('the two reads are 401 signed out and no-store', async () => {
  const url = await serveApp(servers)
  assert.equal((await list(url, undefined)).status, 401)
  assert.equal((await getOne(url, undefined, '0'.repeat(24))).status, 401)
  const cookie = await signIn(url)
  assert.equal((await list(url, cookie)).headers.get('cache-control'), 'no-store')
})

// Intent: the old judge is gone, so a POST from an old tab is a plain 404 whatever its size, and stores nothing
test('there is no Submit to the old judge: a POST is 404 and inserts no row', async () => {
  const url = await serveApp(servers)
  const cookie = await signIn(url)
  for (const raw of ['{}', JSON.stringify({ pad: 'x'.repeat(300 * 1024) })]) {
    const res = await call(url, 'POST', `/problems/${SLUG}/submissions`, { cookie, raw })
    assert.equal(res.status, 404)
    assert.deepEqual(await res.json(), { error: 'Not found' })
  }
  assert.equal(await Submission.countDocuments({}), 0)
})

// Intent: the history stays as it was: newest first, at most 50, this reader and this problem only, with only the list fields
test('the list is newest first, at most 50, the reader\'s own rows for this problem, with only the list fields', async () => {
  const url = await serveApp(servers)
  const cookie = await signIn(url, 'good-ada')
  await signIn(url, 'good-bob')
  const ada = await userOf('good-ada')
  const bob = await userOf('good-bob')
  await Submission.insertMany([
    ...Array.from({ length: 55 }, (_, i) => row(ada._id, i)),
    row(ada._id, 100, { problem: OTHER }),
    row(bob._id, 101),
    row(ada._id, 200, { verdict: 'Accepted', phase: 'lld' }),
  ])
  const { submissions } = await (await list(url, cookie)).json()
  assert.equal(submissions.length, 50)
  assert.equal(submissions[0].verdict, 'Accepted')
  assert.equal(submissions[0].phase, 'lld')
  assert.deepEqual(Object.keys(submissions[0]), ['id', 'status', 'verdict', 'passed', 'total', 'hiddenPassed', 'score', 'solvedWithSolution', 'phase', 'createdAt'])
  const times = submissions.map((s) => Date.parse(s.createdAt))
  assert.deepEqual([...times].sort((a, b) => b - a), times)
  assert.ok(!JSON.stringify(submissions).includes('"ms"'))
  assert.equal((await (await list(url, cookie, OTHER)).json()).submissions.length, 1)
})

// Intent: one stored row reads back with its canvas, files and result, never the run time, and only for its own reader and problem; a row the old judge never
// finished is still there, small
test('GET one gives the reader\'s own stored submission, and a never-finished one without a verdict', async () => {
  const url = await serveApp(servers)
  const ada = await signIn(url, 'good-ada')
  const bob = await signIn(url, 'good-bob')
  const { _id: userId } = await userOf('good-ada')
  const [done, waiting] = await Submission.insertMany([row(userId, 1), row(userId, 2, { status: 'queued', verdict: undefined, pending: true })])
  const got = (await (await getOne(url, ada, done.id)).json()).submission
  assert.equal(got.verdict, 'Wrong Answer')
  assert.deepEqual(got.canvas, { nodes: [] })
  assert.equal(got.files.files['orders.py'], 'x = 1\n')
  assert.deepEqual(got.results, [])
  assert.ok(!JSON.stringify(got).includes('"ms"'))
  assert.deepEqual(Object.keys((await (await getOne(url, ada, waiting.id)).json()).submission), ['id', 'status', 'createdAt'])
  assert.equal((await getOne(url, bob, done.id)).status, 404, 'another reader\'s id is a plain 404')
  assert.equal((await getOne(url, ada, done.id, OTHER)).status, 404)
  assert.equal((await getOne(url, ada, 'not-an-id')).status, 404)
})

// Intent: the old Accepted and design marks stay the reader's: the earliest Accepted, "with solution" told apart, and no mark for another reader
test('the progress reads carry the old judge\'s Accepted and design marks', async () => {
  const url = await serveApp(servers)
  const cookie = await signIn(url)
  const { _id: userId } = await userOf('good')
  const rows = [
    row(userId, 1, { verdict: 'Accepted' }),
    row(userId, 2, { verdict: 'Accepted' }),
    row(userId, 3, { problem: OTHER, verdict: 'Accepted', solvedWithSolution: true }),
  ]
  await Submission.insertMany(rows)
  const progress = await (await call(url, 'GET', '/progress', { cookie })).json()
  assert.equal(progress.accepted[SLUG], rows[0].finishedAt.toISOString())
  assert.deepEqual(progress.solvedWithSolution, [OTHER])
  assert.deepEqual(Object.keys(progress.hldAccepted).sort(), [SLUG, OTHER].sort())
  const one = await (await call(url, 'GET', `/progress/problems/${SLUG}`, { cookie })).json()
  assert.deepEqual(one, { status: null, acceptedAt: rows[0].finishedAt.toISOString(), solvedWithSolution: false, hldAcceptedAt: rows[0].finishedAt.toISOString() })
  const bob = await signIn(url, 'good-bob')
  assert.deepEqual((await (await call(url, 'GET', '/progress', { cookie: bob })).json()).accepted, {})
})
