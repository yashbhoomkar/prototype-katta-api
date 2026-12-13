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
const { loadArticles } = require('../services/articleStore')

const store = loadArticles(path.join(__dirname, '..', '..', 'content', 'articles'))

// no network in tests: any credential "good" is a verified Google user
const verifyToken = async (credential) => {
  if (credential !== 'good') throw new Error('bad token')
  return { sub: 'g-del', email: 'del@example.com', email_verified: true, name: 'Del' }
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
})
after(async () => {
  servers.forEach((s) => s.close())
  await mongoose.disconnect()
  await mongod.stop()
})

// each test gets its own app on a free port
const serve = async (options = {}) => {
  const app = createApp({ store, verifyToken, sessionSecret: 'test-secret', googleClientId: 'client-123.apps.example', quiet: true, ...options })
  const server = await new Promise((resolve) => {
    const s = app.listen(0, () => resolve(s))
  })
  servers.push(server)
  return `http://127.0.0.1:${server.address().port}`
}

// signs in and returns the Cookie header value a browser would send back
const signIn = async (url) => {
  const res = await fetch(`${url}/auth/google`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ credential: 'good', termsAccepted: TERMS_VERSION }),
  })
  return res.headers.get('set-cookie').split(';')[0]
}
const del = (url, cookie, body) =>
  fetch(`${url}/me`, {
    method: 'DELETE',
    headers: { 'Content-Type': 'application/json', ...(cookie && { Cookie: cookie }) },
    ...(body !== undefined && { body: JSON.stringify(body) }),
  })

// the frontend renders its sign-in button from this, so every field matters
test('GET /auth/config is public and returns the Google settings', async () => {
  const url = await serve()
  const res = await fetch(`${url}/auth/config`)
  assert.strictEqual(res.status, 200)
  assert.strictEqual(res.headers.get('cache-control'), 'public, max-age=300')
  assert.deepStrictEqual(await res.json(), { enabled: true, provider: 'google', clientId: 'client-123.apps.example', signinRequired: false, termsVersion: TERMS_VERSION })
})

// the flag must follow config, or the frontend would gate (or not gate) the wrong pages
test('GET /auth/config signinRequired reflects the config', async () => {
  const url = await serve({ signinRequired: true })
  assert.strictEqual((await (await fetch(`${url}/auth/config`)).json()).signinRequired, true)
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
  assert.strictEqual((await fetch(`${url}/auth/me`, { headers: { Cookie: cookie } })).status, 200)

  const res = await del(url, cookie, { confirm: 'delete my account' })
  assert.strictEqual(res.status, 204)
  assert.strictEqual(await User.countDocuments({ googleSub: 'g-del' }), 0)
  // clearing sets the same cookie with an empty value and a past expiry
  assert.match(res.headers.get('set-cookie'), /^tk_session=;/)
  assert.match(res.headers.get('set-cookie'), /Expires=Thu, 01 Jan 1970/)

  // the session rows are deleted with the account, so the old cookie finds nothing
  assert.strictEqual(await Session.countDocuments({}), 0)
  assert.strictEqual((await fetch(`${url}/auth/me`, { headers: { Cookie: cookie } })).status, 401)
})
