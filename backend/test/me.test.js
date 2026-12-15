// tests: /auth/config and DELETE /me with a fake verifier and an in-memory MongoDB
const { test, before, beforeEach, after } = require('node:test')
const assert = require('node:assert')
const path = require('path')
const mongoose = require('mongoose')
const { MongoMemoryServer } = require('mongodb-memory-server')
const createApp = require('../app')
const User = require('../models/User')
const Session = require('../models/Session')
const { TERMS_VERSION } = require('../config')
const Workspace = require('../models/Workspace')
const Progress = require('../models/Progress')
const { loadArticles } = require('../services/articleStore')

// the one origin the frontend is served from here; DELETE /v1/me must send exactly this
const ORIGIN = 'http://localhost:5173'
const store = loadArticles(path.join(__dirname, '..', '..', 'content', 'articles'))

// no network in tests, so a fake verifier stands in for Google
// 'good' is the person under test; 'good-2' is a second person for the per-user limit test
const verifyToken = async (credential) => {
  if (credential === 'good') return { sub: 'g-del', email: 'del@example.com', email_verified: true, name: 'Del' }
  if (credential === 'good-2') return { sub: 'g-two', email: 'two@example.com', email_verified: true, name: 'Two' }
  throw new Error('bad token')
}

// in-memory MongoDB so tests never touch a real database
let mongod
const servers = []
before(async () => {
  mongod = await MongoMemoryServer.create()
  await mongoose.connect(mongod.getUri())
})
// every test starts from empty users and sessions, so no test depends on another's leftovers or on run order
beforeEach(async () => {
  await Session.deleteMany({})
  await User.deleteMany({})
  await Workspace.deleteMany({})
  await Progress.deleteMany({})
})
after(async () => {
  servers.forEach((s) => s.close())
  await mongoose.disconnect()
  await mongod.stop()
})

// each test gets its own app on a free port
// clientOrigin defaults to ORIGIN because /v1/me writes are refused without one
const serve = async (options = {}) => {
  const app = createApp({ store, verifyToken, sessionSecret: 'test-secret', googleClientId: 'client-123.apps.example', clientOrigin: ORIGIN, quiet: true, ...options })
  const server = await new Promise((resolve) => {
    const s = app.listen(0, () => resolve(s))
  })
  servers.push(server)
  return `http://127.0.0.1:${server.address().port}`
}

// signs in and returns the Cookie header value a browser would send back
const signIn = async (url, credential = 'good') => {
  const res = await fetch(`${url}/v1/auth/google`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', Origin: ORIGIN },
    body: JSON.stringify({ credential, termsAccepted: TERMS_VERSION }),
  })
  return res.headers.get('set-cookie').split(';')[0]
}
// origin is a parameter so tests can send a wrong one or none; a page on our frontend always sends ORIGIN
const del = (url, cookie, body, origin = ORIGIN) =>
  fetch(`${url}/v1/me`, {
    method: 'DELETE',
    headers: { 'Content-Type': 'application/json', ...(cookie && { Cookie: cookie }), ...(origin && { Origin: origin }) },
    ...(body !== undefined && { body: JSON.stringify(body) }),
  })

// the frontend renders its sign-in button from this, so every field matters
test('GET /auth/config is public and returns the Google settings', async () => {
  const url = await serve()
  const res = await fetch(`${url}/v1/auth/config`)
  assert.strictEqual(res.status, 200)
  assert.strictEqual(res.headers.get('cache-control'), 'public, max-age=300')
  assert.deepStrictEqual(await res.json(), { enabled: true, provider: 'google', clientId: 'client-123.apps.example', signinRequired: false, termsVersion: TERMS_VERSION })
})

// the flag must follow config, or the frontend would gate (or not gate) the wrong pages
test('GET /auth/config signinRequired reflects the config', async () => {
  const url = await serve({ signinRequired: true })
  assert.strictEqual((await (await fetch(`${url}/v1/auth/config`)).json()).signinRequired, true)
})

// deleting needs a session, so anonymous callers can never delete anything
test('DELETE /me is 401 without a cookie', async () => {
  const url = await serve()
  assert.strictEqual((await del(url, null, { confirm: 'delete my account' })).status, 401)
})

// the confirmation guards against accidental deletes; the user must survive a missing or wrong phrase
test('DELETE /me is 400 without the confirmation and deletes nothing', async () => {
  const url = await serve()
  const cookie = await signIn(url)
  assert.strictEqual((await del(url, cookie)).status, 400)
  assert.strictEqual((await del(url, cookie, { confirm: 'yes' })).status, 400)
  assert.strictEqual(await User.countDocuments({ googleSub: 'g-del' }), 1)
})

// the full flow: user gone, cookie cleared, and the old cookie is useless afterwards
test('DELETE /me deletes the user, clears the cookie and invalidates the old session', async () => {
  const url = await serve()
  const cookie = await signIn(url)
  assert.strictEqual((await fetch(`${url}/v1/auth/me`, { headers: { Cookie: cookie } })).status, 200)

  const res = await del(url, cookie, { confirm: 'delete my account' })
  assert.strictEqual(res.status, 204)
  assert.strictEqual(await User.countDocuments({ googleSub: 'g-del' }), 0)
  // clearing sets the same cookie with an empty value and a past expiry
  assert.match(res.headers.get('set-cookie'), /^tk_session=;/)
  assert.match(res.headers.get('set-cookie'), /Expires=Thu, 01 Jan 1970/)

  // the session rows are deleted with the account, so the old cookie finds nothing
  assert.strictEqual(await Session.countDocuments({}), 0)
  assert.strictEqual((await fetch(`${url}/v1/auth/me`, { headers: { Cookie: cookie } })).status, 401)
})

// Intent: deletion must leave no personal data: the saved work and ticks are the data this feature adds
test('DELETE /v1/me removes the user\'s workspaces and progress, and only theirs', async () => {
  const url = await serve()
  const cookie = await signIn(url)
  const me = await User.findOne({ googleSub: 'g-del' })
  const other = new mongoose.Types.ObjectId()
  const now = new Date()
  await Workspace.create([
    { userId: me._id, problem: 'restaurant-search', version: 1, updatedAt: now },
    { userId: me._id, problem: 'order-status-updates', version: 1, updatedAt: now },
    { userId: other, problem: 'restaurant-search', version: 1, updatedAt: now },
  ])
  await Progress.create([
    { userId: me._id, kind: 'problem', slug: 'restaurant-search', status: 'solved', at: now },
    { userId: me._id, kind: 'article', slug: 'caching', status: 'read', at: now },
    { userId: other, kind: 'article', slug: 'caching', status: 'read', at: now },
  ])

  assert.strictEqual((await del(url, cookie, { confirm: 'delete my account' })).status, 204)
  assert.strictEqual(await Workspace.countDocuments({ userId: me._id }), 0)
  assert.strictEqual(await Progress.countDocuments({ userId: me._id }), 0)
  // the other person's rows must survive, or deletion would be a data-loss bug
  assert.strictEqual(await Workspace.countDocuments({ userId: other }), 1)
  assert.strictEqual(await Progress.countDocuments({ userId: other }), 1)
})

// Intent: a cross-site page must not be able to delete the account with the reader's cookie
test('DELETE /v1/me with a wrong or missing Origin is 403 bad_origin and deletes nothing', async () => {
  const url = await serve()
  const cookie = await signIn(url)
  for (const origin of ['http://evil.example', null]) {
    const res = await del(url, cookie, { confirm: 'delete my account' }, origin)
    assert.strictEqual(res.status, 403)
    assert.deepStrictEqual(await res.json(), { error: 'bad_origin' })
  }
  assert.strictEqual(await User.countDocuments({ googleSub: 'g-del' }), 1)
})

// Intent: fail closed: with no FRONTEND_ORIGIN there is nothing to compare to, so writes must be refused rather than allowed
test('/v1/me writes are refused when no clientOrigin is configured', async () => {
  // sign-in itself needs an origin now, so the session comes from a normal app; same database and secret, so the cookie is valid on the other
  const cookie = await signIn(await serve())
  const url = await serve({ clientOrigin: undefined })
  const res = await del(url, cookie, { confirm: 'delete my account' }, ORIGIN)
  assert.strictEqual(res.status, 403)
  assert.strictEqual(await User.countDocuments({ googleSub: 'g-del' }), 1)
})

// Intent: reads change nothing, so they need no Origin (a browser sends none on a same-site GET)
test('a GET under /v1/me needs no Origin', async () => {
  const url = await serve()
  const cookie = await signIn(url)
  const res = await fetch(`${url}/v1/me/progress`, { headers: { Cookie: cookie } })
  assert.strictEqual(res.status, 200)
})

// Intent: personal data must never be cached, and refusals are marked too in case a cache stores them
test('every /v1/me response is Cache-Control: no-store', async () => {
  const url = await serve()
  const cookie = await signIn(url)
  const responses = [
    await fetch(`${url}/v1/me/progress`),
    await fetch(`${url}/v1/me/progress`, { headers: { Cookie: cookie } }),
    await del(url, cookie, undefined, 'http://evil.example'),
    await del(url, cookie),
  ]
  assert.deepStrictEqual(responses.map((r) => r.status), [401, 200, 403, 400])
  for (const res of responses) assert.strictEqual(res.headers.get('cache-control'), 'no-store')
})

// Intent: the limit stops a runaway autosave loop; Retry-After tells a polite client when to try again
test('writes over the per-user limit are 429 with Retry-After', async () => {
  const url = await serve({ meWriteLimit: 2 })
  const cookie = await signIn(url)
  const put = () => fetch(`${url}/v1/me/progress/articles/caching`, {
    method: 'PUT',
    headers: { 'Content-Type': 'application/json', Cookie: cookie, Origin: ORIGIN },
    body: JSON.stringify({ status: 'read' }),
  })
  assert.strictEqual((await put()).status, 200)
  assert.strictEqual((await put()).status, 200)
  const third = await put()
  assert.strictEqual(third.status, 429)
  assert.deepStrictEqual(await third.json(), { error: 'too_many_requests' })
  const retry = Number(third.headers.get('retry-after'))
  assert.ok(Number.isInteger(retry) && retry >= 1 && retry <= 60, `Retry-After was ${retry}`)
  // reads are not writes, so a blocked writer can still load the page
  assert.strictEqual((await fetch(`${url}/v1/me/progress`, { headers: { Cookie: cookie } })).status, 200)
})

// Intent: the limit is per user: one noisy reader must not lock out another
test('the write limit is counted per user', async () => {
  const url = await serve({ meWriteLimit: 1 })
  const a = await signIn(url, 'good')
  const put = (cookie) => fetch(`${url}/v1/me/progress/articles/caching`, {
    method: 'PUT',
    headers: { 'Content-Type': 'application/json', Cookie: cookie, Origin: ORIGIN },
    body: JSON.stringify({ status: 'read' }),
  })
  assert.strictEqual((await put(a)).status, 200)
  assert.strictEqual((await put(a)).status, 429)
  // a second person signs in through the same fake verifier with a different Google id
  const b = await signIn(url, 'good-2')
  assert.strictEqual((await put(b)).status, 200)
})

// Intent: an autosave already past sign-in when the delete came can write a row after the first sweep; the second sweep must remove it
test('DELETE /v1/me sweeps again later and removes a row written after the first sweep', async () => {
  const url = await serve({ deleteSweepDelayMs: 100 })
  const cookie = await signIn(url)
  const me = await User.findOne({ googleSub: 'g-del' })
  assert.strictEqual((await del(url, cookie, { confirm: 'delete my account' })).status, 204)
  // the straggler: written after the response, i.e. after the first sweep
  await Workspace.create({ userId: me._id, problem: 'restaurant-search', version: 1, updatedAt: new Date() })
  await Progress.create({ userId: me._id, kind: 'problem', slug: 'restaurant-search', status: 'attempted', at: new Date() })
  // poll instead of one fixed sleep so a slow machine doesn't make the test flaky
  const deadline = Date.now() + 5000
  while (Date.now() < deadline && (await Workspace.countDocuments({ userId: me._id })) + (await Progress.countDocuments({ userId: me._id })) > 0) {
    await new Promise((r) => setTimeout(r, 50))
  }
  assert.strictEqual(await Workspace.countDocuments({ userId: me._id }), 0)
  assert.strictEqual(await Progress.countDocuments({ userId: me._id }), 0)
})

// Intent: a path that is not a route must be the JSON 404, not a 401 or 403 that would suggest it exists
test('unknown paths under /v1/me are 404 even signed out or with a bad Origin', async () => {
  const url = await serve()
  const signedOut = await fetch(`${url}/v1/me/stats`)
  assert.strictEqual(signedOut.status, 404)
  assert.deepStrictEqual(await signedOut.json(), { error: 'Not found' })
  const cookie = await signIn(url)
  const badOrigin = await fetch(`${url}/v1/me/anything`, { method: 'POST', headers: { Cookie: cookie, Origin: 'http://evil.example' } })
  assert.strictEqual(badOrigin.status, 404)
})
