// tests: Google sign-in with a fake verifier and an in-memory MongoDB
const { test, before, after } = require('node:test')
const assert = require('node:assert')
const path = require('path')
const mongoose = require('mongoose')
const { MongoMemoryServer } = require('mongodb-memory-server')
const createApp = require('../app')
const User = require('../models/User')
const { loadArticles } = require('../services/articleStore')

const store = loadArticles(path.join(__dirname, '..', '..', 'content', 'articles'))

// the fake verifier: the "credential" picks what Google would have said
const payloads = {
  good: { sub: 'g-1', email: 'a@example.com', email_verified: true, name: 'Ada', picture: 'http://pic/a' },
  unverified: { sub: 'g-2', email: 'b@example.com', email_verified: false, name: 'Bob' },
}
const verifyToken = async (credential) => {
  if (!payloads[credential]) throw new Error('bad token')
  return payloads[credential]
}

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

const serve = async (options = {}) => {
  const app = createApp({ store, verifyToken, jwtSecret: 'test-secret', quiet: true, ...options })
  const server = await new Promise((resolve) => {
    const s = app.listen(0, () => resolve(s))
  })
  servers.push(server)
  return `http://127.0.0.1:${server.address().port}`
}

const signIn = (url, credential) =>
  fetch(`${url}/auth/google`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ credential }),
  })
const cookieOf = (res) => res.headers.get('set-cookie').split(';')[0]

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
  assert.strictEqual(await User.countDocuments({ googleId: 'g-1' }), 1)
})

test('cookie is Secure in production mode', async () => {
  const url = await serve({ secureCookie: true })
  assert.match((await signIn(url, 'good')).headers.get('set-cookie'), /Secure/)
})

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

test('signout clears the cookie', async () => {
  const url = await serve()
  const res = await fetch(`${url}/auth/signout`, { method: 'POST' })
  assert.strictEqual(res.status, 204)
  assert.match(res.headers.get('set-cookie'), /^tk_session=;.*Expires=Thu, 01 Jan 1970/)
})

test('invalid token is 401', async () => {
  const url = await serve()
  assert.strictEqual((await signIn(url, 'forged')).status, 401)
})

test('unverified email is 401', async () => {
  const url = await serve()
  assert.strictEqual((await signIn(url, 'unverified')).status, 401)
  assert.strictEqual(await User.countDocuments({ googleId: 'g-2' }), 0)
})

test('missing or bad credential is 400', async () => {
  const url = await serve()
  assert.strictEqual((await signIn(url, undefined)).status, 400)
  assert.strictEqual((await signIn(url, '')).status, 400)
  assert.strictEqual((await signIn(url, 123)).status, 400)
})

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

test('CORS allows the client origin with credentials', async () => {
  const url = await serve({ clientOrigin: 'http://localhost:5173' })
  const res = await fetch(`${url}/hello-world`, { headers: { Origin: 'http://localhost:5173' } })
  assert.strictEqual(res.headers.get('access-control-allow-origin'), 'http://localhost:5173')
  assert.strictEqual(res.headers.get('access-control-allow-credentials'), 'true')
})
