// tests: Google sign-in with a fake verifier and an in-memory MongoDB
const { test, before, after } = require('node:test')
const assert = require('node:assert')
const path = require('path')
const mongoose = require('mongoose')
const { MongoMemoryServer } = require('mongodb-memory-server')
const createApp = require('../app')
const User = require('../models/User')
const { loadArticles } = require('../services/articleStore')

// the real articles, so the gating tests exercise real routes
const store = loadArticles(path.join(__dirname, '..', '..', 'content', 'articles'))

// the fake verifier: the "credential" picks what Google would have said
// the fake verifier: the "credential" picks what Google would have said (no network in tests)
const payloads = {
  good: { sub: 'g-1', email: 'a@example.com', email_verified: true, name: 'Ada', picture: 'http://pic/a' },
  unverified: { sub: 'g-2', email: 'b@example.com', email_verified: false, name: 'Bob' },
}
const verifyToken = async (credential) => {
  if (!payloads[credential]) throw new Error('bad token')
  return payloads[credential]
}

// in-memory MongoDB so tests never touch a real database; started once for the whole file
let mongod
const servers = []
before(async () => {
  mongod = await MongoMemoryServer.create()
  await mongoose.connect(mongod.getUri())
})
after(async () => {
  servers.forEach((s) => s.close())
  await mongoose.disconnect()
  await mongod.stop()
})

// each test gets its own app with its own options, on a free port, so tests don't affect each other
const serve = async (options = {}) => {
  const app = createApp({ store, verifyToken, jwtSecret: 'test-secret', quiet: true, ...options })
  const server = await new Promise((resolve) => {
    const s = app.listen(0, () => resolve(s))
  })
  servers.push(server)
  return `http://127.0.0.1:${server.address().port}`
}

// helper so tests read as intent, not fetch boilerplate
const signIn = (url, credential) =>
  fetch(`${url}/auth/google`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ credential }),
  })
// just name=value, the form a browser sends back in a Cookie header
const cookieOf = (res) => res.headers.get('set-cookie').split(';')[0]

// covers the cookie flags (httpOnly, Lax) and that a repeat sign-in doesn't duplicate the user
test('sign-in sets the cookie and upserts the user once', async () => {
  const url = await serve()
  const res = await signIn(url, 'good')
  assert.strictEqual(res.status, 200)
  const setCookie = res.headers.get('set-cookie')
  assert.match(setCookie, /^tk_session=/)
  assert.match(setCookie, /HttpOnly/)
  assert.match(setCookie, /SameSite=Lax/)
  assert.match(setCookie, /Path=\//)
  assert.doesNotMatch(setCookie, /Secure/)
  const { user } = await res.json()
  assert.strictEqual(user.email, 'a@example.com')
  assert.deepStrictEqual(Object.keys(user).sort(), ['email', 'id', 'name', 'picture'])

  assert.strictEqual((await signIn(url, 'good')).status, 200)
  assert.strictEqual(await User.countDocuments({ googleSub: 'g-1' }), 1)
})

// Secure must follow the production flag, or the cookie is dropped over plain HTTP in dev
test('cookie is Secure in production mode', async () => {
  const url = await serve({ secureCookie: true })
  assert.match((await signIn(url, 'good')).headers.get('set-cookie'), /Secure/)
})

// proves the session works end to end and that forged cookies are rejected
test('/auth/me with and without the cookie', async () => {
  const url = await serve()
  const cookie = cookieOf(await signIn(url, 'good'))
  const ok = await fetch(`${url}/auth/me`, { headers: { Cookie: cookie } })
  assert.strictEqual(ok.status, 200)
  assert.strictEqual((await ok.json()).user.email, 'a@example.com')

  const no = await fetch(`${url}/auth/me`)
  assert.strictEqual(no.status, 401)
  assert.deepStrictEqual(await no.json(), { error: 'Signed out' })

  const bad = await fetch(`${url}/auth/me`, { headers: { Cookie: 'tk_session=garbage' } })
  assert.strictEqual(bad.status, 401)
})

// the cookie must be cleared with matching options or the browser keeps it
test('signout clears the cookie', async () => {
  const url = await serve()
  const res = await fetch(`${url}/auth/signout`, { method: 'POST' })
  assert.strictEqual(res.status, 204)
  assert.match(res.headers.get('set-cookie'), /^tk_session=;.*Expires=Thu, 01 Jan 1970/)
})

// a failed Google verification must never create a session
test('invalid token is 401', async () => {
  const url = await serve()
  assert.strictEqual((await signIn(url, 'forged')).status, 401)
})

// email_verified is required, and no user row may be created for a rejected sign-in
test('unverified email is 401', async () => {
  const url = await serve()
  assert.strictEqual((await signIn(url, 'unverified')).status, 401)
  assert.strictEqual(await User.countDocuments({ googleSub: 'g-2' }), 0)
})

// bad input is a client error (400), distinct from failed verification (401)
test('missing or bad credential is 400', async () => {
  const url = await serve()
  assert.strictEqual((await signIn(url, undefined)).status, 400)
  assert.strictEqual((await signIn(url, '')).status, 400)
  assert.strictEqual((await signIn(url, 123)).status, 400)
})

// gating is opt-in, covers private caching and that non-article routes stay open
test('SIGNIN_REQUIRED gates the articles', async () => {
  const open = await serve()
  assert.strictEqual((await fetch(`${open}/articles`)).status, 200)

  const gated = await serve({ signinRequired: true })
  assert.strictEqual((await fetch(`${gated}/articles`)).status, 401)
  assert.strictEqual((await fetch(`${gated}/articles/caching`)).status, 401)
  assert.strictEqual((await fetch(`${gated}/hello-world`)).status, 200)

  const cookie = cookieOf(await signIn(gated, 'good'))
  const res = await fetch(`${gated}/articles/caching`, { headers: { Cookie: cookie } })
  assert.strictEqual(res.status, 200)
  assert.match(res.headers.get('cache-control'), /^private/)
  assert.strictEqual((await fetch(`${gated}/articles`, { headers: { Cookie: cookie } })).status, 200)
})

// the frontend is on another origin and needs credentials to send the cookie
test('CORS allows the client origin with credentials', async () => {
  const url = await serve({ clientOrigin: 'http://localhost:5173' })
  const res = await fetch(`${url}/hello-world`, { headers: { Origin: 'http://localhost:5173' } })
  assert.strictEqual(res.headers.get('access-control-allow-origin'), 'http://localhost:5173')
  assert.strictEqual(res.headers.get('access-control-allow-credentials'), 'true')
})

// a database failure must surface as 500, not be disguised as a signed-out 401
test('database error in requireAuth is 500, not 401', async () => {
  const url = await serve()
  const cookie = cookieOf(await signIn(url, 'good'))
  const original = User.findById
  // stubbed to simulate the database going down after a valid token is presented
  User.findById = () => { throw new Error('db down') }
  const origError = console.error
  console.error = () => {} // the app error handler logs; keep test output clean
  try {
    const res = await fetch(`${url}/auth/me`, { headers: { Cookie: cookie } })
    assert.strictEqual(res.status, 500)
  } finally {
    User.findById = original
    console.error = origError
  }
})
