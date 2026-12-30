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
const PendingDeletion = require('../models/PendingDeletion')
const { retryPendingDeletions } = require('../services/accountDeletion')
const { loadArticles } = require('../services/articleStore')
const { loadProblems } = require('../services/problemStore')
const { loadComponents } = require('../services/componentStore')

// the one origin the frontend is served from here; DELETE /v1/me must send exactly this
const ORIGIN = 'http://localhost:5173'
const store = loadArticles(path.join(__dirname, '..', '..', 'content', 'articles'))
// the app refuses to be built without the problem store (the /v1/me routes need it), so every test app gets the real one
const problemStore = loadProblems(path.join(__dirname, '..', '..', 'content', 'problems'), store)
// the app refuses to be built without the component store (the /v1/me routes need it), so every test app gets the real one
const componentStore = loadComponents(path.join(__dirname, '..', '..', 'content', 'components.json'))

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
  // deletions leave a note for the grace period, so earlier tests' notes would otherwise be counted by the retry test
  await PendingDeletion.deleteMany({})
})
after(async () => {
  servers.forEach((s) => s.close())
  await mongoose.disconnect()
  await mongod.stop()
})

// each test gets its own app on a free port
// clientOrigin defaults to ORIGIN because /v1/me writes are refused without one
const serve = async (options = {}) => {
  const app = createApp({ store, problemStore, componentStore, verifyToken, sessionSecret: 'test-secret', googleClientId: 'client-123.apps.example', clientOrigin: ORIGIN, quiet: true, ...options })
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
    { userId: me._id, problem: 'restaurant-search', updatedAt: now },
    { userId: me._id, problem: 'order-status-updates', updatedAt: now },
    { userId: other, problem: 'restaurant-search', updatedAt: now },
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

// Intent: a missing store must fail when the app is built, not as a TypeError on some user's first request
test('createApp throws at construction when a content store is missing', () => {
  const base = { verifyToken, sessionSecret: 'test-secret', quiet: true }
  assert.throws(() => createApp({ ...base, store }), /needs articleStore, problemStore and componentStore/)
  assert.throws(() => createApp({ ...base, problemStore }), /needs articleStore, problemStore and componentStore/)
})

// Intent: an env value with a trailing slash ("https://x.cc/") must still accept the browser's real Origin ("https://x.cc"), not lock the frontend out
test('a clientOrigin with trailing slashes still accepts the exact Origin, and a missing or different Origin stays refused', async () => {
  const url = await serve({ clientOrigin: `${ORIGIN}//` })
  const cookie = await signIn(url)
  const put = (origin) => fetch(`${url}/v1/me/progress/articles/caching`, {
    method: 'PUT',
    headers: { 'Content-Type': 'application/json', Cookie: cookie, ...(origin && { Origin: origin }) },
    body: JSON.stringify({ status: 'read' }),
  })
  assert.strictEqual((await put(ORIGIN)).status, 200)
  // the header is compared exactly: a slash on the request side, no Origin and a foreign one all fail closed
  assert.strictEqual((await put(`${ORIGIN}/`)).status, 403)
  assert.strictEqual((await put(null)).status, 403)
  assert.strictEqual((await put('http://evil.example')).status, 403)
})

// Intent: syscode is served at two addresses; both must read and write, each answer must name the caller's own address, and no other may pass
test('several clientOrigins are each accepted and named back, and any other stays refused', async () => {
  const second = 'https://second.example'
  const url = await serve({ clientOrigin: [ORIGIN, `${second}/`] })
  const cookie = await signIn(url)
  const put = (origin) => fetch(`${url}/v1/me/progress/articles/caching`, {
    method: 'PUT',
    headers: { 'Content-Type': 'application/json', Cookie: cookie, Origin: origin },
    body: JSON.stringify({ status: 'read' }),
  })
  for (const origin of [ORIGIN, second]) {
    const res = await put(origin)
    assert.strictEqual(res.status, 200)
    assert.strictEqual(res.headers.get('access-control-allow-origin'), origin)
  }
  for (const origin of ['http://evil.example', `${ORIGIN},${second}`, 'https://second.example.evil.example']) {
    const res = await put(origin)
    assert.strictEqual(res.status, 403)
    assert.strictEqual(res.headers.get('access-control-allow-origin'), null)
  }
})

// Intent: the CORS layer must expose Retry-After, or a cross-origin frontend can't read the backoff hint on a 429
test('a 429 for an allowed Origin exposes Retry-After to the browser', async () => {
  const url = await serve({ meWriteLimit: 1 })
  const cookie = await signIn(url)
  const put = () => fetch(`${url}/v1/me/progress/articles/caching`, {
    method: 'PUT',
    headers: { 'Content-Type': 'application/json', Cookie: cookie, Origin: ORIGIN },
    body: JSON.stringify({ status: 'read' }),
  })
  await put()
  const limited = await put()
  assert.strictEqual(limited.status, 429)
  assert.match(limited.headers.get('access-control-expose-headers'), /Retry-After/i)
})

// Intent: once the user row is deleted the account is gone, so a failing cleanup must not turn DELETE into a 500: it answers 204 with the cookie cleared, the note stays, and the retry removes the leftovers
test('DELETE /v1/me answers 204 when cleanup fails after the user row is gone, and the retry finishes it', async (t) => {
  const url = await serve()
  const cookie = await signIn(url)
  const me = await User.findOne({ googleSub: 'g-del' })
  await Workspace.create({ userId: me._id, problem: 'restaurant-search', updatedAt: new Date() })
  t.mock.method(Workspace, 'deleteMany', () => Promise.reject(Object.assign(new Error('disk full'), { name: 'MongoServerError' })))
  const origError = console.error
  console.error = () => {}
  let res
  try {
    res = await del(url, cookie, { confirm: 'delete my account' })
  } finally {
    console.error = origError
    t.mock.restoreAll()
  }
  assert.strictEqual(res.status, 204)
  assert.match(res.headers.get('set-cookie'), /^tk_session=;/)
  assert.strictEqual(await User.countDocuments({ _id: me._id }), 0)
  assert.strictEqual(await PendingDeletion.countDocuments({ userId: me._id }), 1)
  assert.strictEqual(await Workspace.countDocuments({ userId: me._id }), 1)

  assert.deepStrictEqual(await retryPendingDeletions({ minAgeMs: 0 }), { swept: 1, finished: 0, abandoned: 0 })
  assert.strictEqual(await Workspace.countDocuments({ userId: me._id }), 0)
})
