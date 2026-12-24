// tests: Google sign-in with a fake verifier and an in-memory MongoDB
const { test, before, beforeEach, after } = require('node:test')
const assert = require('node:assert')
const path = require('path')
const mongoose = require('mongoose')
const { MongoMemoryServer } = require('mongodb-memory-server')
const createApp = require('../app')
const crypto = require('crypto')
const User = require('../models/User')
const Session = require('../models/Session')
const { TERMS_VERSION } = require('../config')
const { SESSION_MS } = require('../services/sessions')
const { loadArticles } = require('../services/articleStore')
const { loadProblems } = require('../services/problemStore')
const { loadComponents } = require('../services/componentStore')

// the real articles, so the gating tests exercise real routes
const store = loadArticles(path.join(__dirname, '..', '..', 'content', 'articles'))
// the app refuses to be built without the problem store (the /v1/me routes need it), so every test app gets the real one
const problemStore = loadProblems(path.join(__dirname, '..', '..', 'content', 'problems'), store)
// the app refuses to be built without the component store (the /v1/me routes need it), so every test app gets the real one
const componentStore = loadComponents(path.join(__dirname, '..', '..', 'content', 'components.json'))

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

// the one origin the frontend is served from in these tests; cookie-changing POSTs must send exactly this, as a real page does
const ORIGIN = 'http://localhost:5173'

// each test gets its own app with its own options, on a free port, so tests don't affect each other
// clientOrigin defaults to ORIGIN because sign-in and sign-out POSTs are refused without a matching Origin
const serve = async (options = {}) => {
  const app = createApp({ store, problemStore, componentStore, verifyToken, sessionSecret: 'test-secret', clientOrigin: ORIGIN, quiet: true, ...options })
  const server = await new Promise((resolve) => {
    const s = app.listen(0, () => resolve(s))
  })
  servers.push(server)
  return `http://127.0.0.1:${server.address().port}`
}

// helper so tests read as intent, not fetch boilerplate
// termsAccepted defaults to the current version because most tests are not about the Terms
const signIn = (url, credential, termsAccepted = TERMS_VERSION) =>
  fetch(`${url}/v1/auth/google`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', Origin: ORIGIN },
    body: JSON.stringify({ credential, termsAccepted }),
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
  const ok = await fetch(`${url}/v1/auth/me`, { headers: { Cookie: cookie } })
  assert.strictEqual(ok.status, 200)
  assert.strictEqual((await ok.json()).user.email, 'a@example.com')

  const no = await fetch(`${url}/v1/auth/me`)
  assert.strictEqual(no.status, 401)
  assert.deepStrictEqual(await no.json(), { error: 'Signed out' })

  const bad = await fetch(`${url}/v1/auth/me`, { headers: { Cookie: 'tk_session=garbage' } })
  assert.strictEqual(bad.status, 401)
})

// the cookie must be cleared with matching options or the browser keeps it
test('signout clears the cookie', async () => {
  const url = await serve()
  const res = await fetch(`${url}/v1/auth/signout`, { method: 'POST', headers: { Origin: ORIGIN } })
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

// gating is opt-in, covers private caching and that non-article routes (health) stay open
// (tech.katta.cc's rule: the list is public, a free article is whole, a paid one is a preview until sign-in)
test('SIGNIN_REQUIRED gates the paid articles', async () => {
  const open = await serve()
  assert.strictEqual((await fetch(`${open}/v1/articles`)).status, 200)
  assert.strictEqual((await (await fetch(`${open}/v1/articles/caching`)).json()).article.locked, undefined)

  const gated = await serve({ signinRequired: true })
  assert.strictEqual((await fetch(`${gated}/v1/articles`)).status, 200)
  assert.strictEqual((await (await fetch(`${gated}/v1/articles/caching`)).json()).article.locked, true)
  assert.strictEqual((await (await fetch(`${gated}/v1/articles/url-shortener`)).json()).article.locked, undefined)
  assert.strictEqual((await fetch(`${gated}/health`)).status, 200)

  const cookie = cookieOf(await signIn(gated, 'good'))
  const res = await fetch(`${gated}/v1/articles/caching`, { headers: { Cookie: cookie } })
  assert.strictEqual(res.status, 200)
  assert.strictEqual((await res.json()).article.locked, undefined)
  assert.match(res.headers.get('cache-control'), /^private/)
  assert.strictEqual((await fetch(`${gated}/v1/articles`, { headers: { Cookie: cookie } })).status, 200)
})

// the frontend is on another origin and needs credentials to send the cookie
test('CORS allows the client origin with credentials', async () => {
  const url = await serve({ clientOrigin: ORIGIN })
  const res = await fetch(`${url}/health`, { headers: { Origin: ORIGIN } })
  assert.strictEqual(res.headers.get('access-control-allow-origin'), 'http://localhost:5173')
  assert.strictEqual(res.headers.get('access-control-allow-credentials'), 'true')
})

// a database failure must surface as 500, not be disguised as a signed-out 401
test('database error in requireAuth is 500, not 401', async () => {
  const url = await serve()
  const cookie = cookieOf(await signIn(url, 'good'))
  const original = User.findById
  // stubbed to simulate the database going down after a valid session is presented
  User.findById = () => { throw new Error('db down') }
  const origError = console.error
  console.error = () => {} // the app error handler logs; keep test output clean
  try {
    const res = await fetch(`${url}/v1/auth/me`, { headers: { Cookie: cookie } })
    assert.strictEqual(res.status, 500)
  } finally {
    User.findById = original
    console.error = origError
  }
})

// the raw token lives only in the cookie; the database must hold just its HMAC so a leak gives no working cookies
test('sign-in stores a hashed token, not the raw one', async () => {
  const url = await serve()
  const cookie = cookieOf(await signIn(url, 'good'))
  const raw = cookie.split('=')[1]
  const user = await User.findOne({ googleSub: 'g-1' })
  const rows = await Session.find({ userId: user._id })
  assert.strictEqual(rows.length, 1)
  assert.notStrictEqual(rows[0].tokenHash, raw)
  assert.strictEqual(rows[0].tokenHash, crypto.createHmac('sha256', 'test-secret').update(raw).digest('hex'))
  assert.ok(Math.abs(rows[0].expiresAt.getTime() - rows[0].createdAt.getTime() - SESSION_MS) < 5000)
})

// an expired row can linger until the TTL sweep, so requireAuth must check expiry itself
test('an expired session is 401', async () => {
  const url = await serve()
  const cookie = cookieOf(await signIn(url, 'good'))
  await Session.updateMany({}, { expiresAt: new Date(Date.now() - 1000) })
  assert.strictEqual((await fetch(`${url}/v1/auth/me`, { headers: { Cookie: cookie } })).status, 401)
})

// active users stay signed in, but never beyond 90 days from sign-in
test('sliding renewal extends expiry and caps at 90 days from creation', async () => {
  const url = await serve()
  const cookie = cookieOf(await signIn(url, 'good'))
  const day = 24 * 60 * 60 * 1000

  // used 2 days ago and about to expire: renewal pushes it out to 30 days from now
  await Session.updateMany({}, { lastUsedAt: new Date(Date.now() - 2 * day), expiresAt: new Date(Date.now() + day) })
  assert.strictEqual((await fetch(`${url}/v1/auth/me`, { headers: { Cookie: cookie } })).status, 200)
  let row = await Session.findOne({})
  assert.ok(Math.abs(row.expiresAt.getTime() - (Date.now() + 30 * day)) < 10000)

  // created 80 days ago: 30 more days would pass the ceiling, so it stops at createdAt + 90 days
  const createdAt = new Date(Date.now() - 80 * day)
  await Session.updateMany({}, { createdAt, lastUsedAt: new Date(Date.now() - 2 * day), expiresAt: new Date(Date.now() + day) })
  assert.strictEqual((await fetch(`${url}/v1/auth/me`, { headers: { Cookie: cookie } })).status, 200)
  row = await Session.findOne({})
  assert.strictEqual(row.expiresAt.getTime(), createdAt.getTime() + 90 * day)

  // used within the last day: no write, so expiry is unchanged
  const before = row.expiresAt.getTime()
  await fetch(`${url}/v1/auth/me`, { headers: { Cookie: cookie } })
  assert.strictEqual((await Session.findOne({})).expiresAt.getTime(), before)
})

// signing out must really end the session server-side, not just ask the browser to forget it
test('signout deletes the session and the old cookie is 401', async () => {
  const url = await serve()
  const cookie = cookieOf(await signIn(url, 'good'))
  const before = await Session.countDocuments({})
  const res = await fetch(`${url}/v1/auth/signout`, { method: 'POST', headers: { Cookie: cookie, Origin: ORIGIN } })
  assert.strictEqual(res.status, 204)
  assert.strictEqual(await Session.countDocuments({}), before - 1)
  assert.strictEqual((await fetch(`${url}/v1/auth/me`, { headers: { Cookie: cookie } })).status, 401)
  // signing out again with the dead cookie still succeeds
  assert.strictEqual((await fetch(`${url}/v1/auth/signout`, { method: 'POST', headers: { Cookie: cookie, Origin: ORIGIN } })).status, 204)
})

// "sign out everywhere" must remove every device's session, not just the current one
test('signout-all deletes every session of the user', async () => {
  const url = await serve()
  const first = cookieOf(await signIn(url, 'good'))
  const second = cookieOf(await signIn(url, 'good'))
  const user = await User.findOne({ googleSub: 'g-1' })
  assert.ok((await Session.countDocuments({ userId: user._id })) >= 2)

  assert.strictEqual((await fetch(`${url}/v1/auth/signout-all`, { method: 'POST', headers: { Origin: ORIGIN } })).status, 401)
  const res = await fetch(`${url}/v1/auth/signout-all`, { method: 'POST', headers: { Cookie: first, Origin: ORIGIN } })
  assert.strictEqual(res.status, 204)
  assert.strictEqual(await Session.countDocuments({ userId: user._id }), 0)
  assert.strictEqual((await fetch(`${url}/v1/auth/me`, { headers: { Cookie: second } })).status, 401)
})

// the Terms gate comes before Google and the database, so a refused sign-in leaves no trace
test('missing or wrong termsAccepted is 400 terms_required and creates no user', async () => {
  const url = await serve()
  for (const accepted of [null, '', '1999-01-01', true]) {
    const res = await signIn(url, 'good', accepted)
    assert.strictEqual(res.status, 400)
    assert.deepStrictEqual(await res.json(), { error: 'terms_required', termsVersion: TERMS_VERSION })
  }
  // even a bad credential gets terms_required first, proving Google is not asked
  assert.strictEqual((await signIn(url, 'forged', null)).status, 400)
  assert.strictEqual(await User.countDocuments({ googleSub: 'g-1' }), 0)
})

// terms.at is evidence of when they first accepted this version, so a repeat sign-in must not move it
test('accepting the Terms is saved and a second sign-in keeps terms.at', async () => {
  const url = await serve()
  await signIn(url, 'good')
  const first = await User.findOne({ googleSub: 'g-1' })
  assert.strictEqual(first.terms.version, TERMS_VERSION)
  assert.ok(first.terms.at instanceof Date)

  await new Promise((resolve) => setTimeout(resolve, 20))
  await signIn(url, 'good')
  const second = await User.findOne({ googleSub: 'g-1' })
  assert.strictEqual(second.terms.at.getTime(), first.terms.at.getTime())

  // a user who accepted an older version is asked again and the record moves to the new version
  await User.updateOne({ googleSub: 'g-1' }, { terms: { at: new Date(0), version: 'old' } })
  await signIn(url, 'good')
  const third = await User.findOne({ googleSub: 'g-1' })
  assert.strictEqual(third.terms.version, TERMS_VERSION)
  assert.ok(third.terms.at.getTime() > 0)
})

// the client must learn the version to show and send back
test('/auth/config includes termsVersion', async () => {
  const url = await serve()
  assert.strictEqual((await (await fetch(`${url}/v1/auth/config`)).json()).termsVersion, TERMS_VERSION)
})

// the cookie's maxAge is fixed at sign-in, so a renewed session must re-set it or an active user is logged out at day 30
test('renewal re-sets the cookie with a new Max-Age, and only when due', async () => {
  const url = await serve()
  const cookie = cookieOf(await signIn(url, 'good'))
  const day = 24 * 60 * 60 * 1000

  // just signed in: renewal not due, so no Set-Cookie
  assert.strictEqual((await fetch(`${url}/v1/auth/me`, { headers: { Cookie: cookie } })).headers.get('set-cookie'), null)

  // last used 2 days ago: renewal is due, so the same token comes back with a fresh 30-day Max-Age
  await Session.updateMany({}, { lastUsedAt: new Date(Date.now() - 2 * day) })
  const res = await fetch(`${url}/v1/auth/me`, { headers: { Cookie: cookie } })
  const setCookie = res.headers.get('set-cookie')
  assert.ok(setCookie.startsWith(cookie + ';'))
  assert.match(setCookie, /HttpOnly/)
  const maxAge = Number(setCookie.match(/Max-Age=(\d+)/)[1])
  assert.ok(Math.abs(maxAge - 30 * 24 * 60 * 60) < 30)
})

// WHY: the Google ID token arrives in the request body; body-parser errors carry that body, and logging it would leak a live credential
test('malformed JSON to /auth/google is 400 and the token never reaches the logs', async () => {
  const url = await serve()
  const secret = 'SECRET-ID-TOKEN-abc123'
  const logged = []
  const origError = console.error
  console.error = (...args) => logged.push(args.map((a) => (a instanceof Error ? `${a.stack} ${JSON.stringify(a)}` : typeof a === 'string' ? a : JSON.stringify(a))).join(' '))
  try {
    const res = await fetch(`${url}/v1/auth/google`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Origin: ORIGIN },
      body: `{"credential":"${secret}",`,
    })
    assert.strictEqual(res.status, 400)
  } finally {
    console.error = origError
  }
  assert.ok(logged.length > 0, 'the error was still logged')
  assert.ok(!logged.join('\n').includes(secret), 'the token must not appear in the logs')
})

// WHY: a 500 must not show its message to the client (it can name a path, query or key); only expose-marked errors may
test('the error handler hides the message of a non-exposed error', async () => {
  const url = await serve()
  const cookie = cookieOf(await signIn(url, 'good'))
  const original = User.findById
  User.findById = () => { throw new Error('secret internal detail') }
  const origError = console.error
  console.error = () => {}
  try {
    const res = await fetch(`${url}/v1/auth/me`, { headers: { Cookie: cookie } })
    assert.strictEqual(res.status, 500)
    assert.deepStrictEqual(await res.json(), { error: 'Something went wrong' })
  } finally {
    User.findById = original
    console.error = origError
  }
})

// WHY: when sign-in is required, a revalidation without a cookie must never be a 304 that confirms the full text: the preview has its own tag
test('304 on /articles/:slug works with a session and gives a visitor the preview when sign-in is required', async () => {
  const gated = await serve({ signinRequired: true })
  const cookie = cookieOf(await signIn(gated, 'good'))
  const first = await fetch(`${gated}/v1/articles/caching`, { headers: { Cookie: cookie } })
  const etag = first.headers.get('etag')
  const second = await fetch(`${gated}/v1/articles/caching`, { headers: { Cookie: cookie, 'If-None-Match': etag } })
  assert.strictEqual(second.status, 304)
  assert.match(second.headers.get('cache-control'), /^private/)
  const anon = await fetch(`${gated}/v1/articles/caching`, { headers: { 'If-None-Match': etag } })
  assert.strictEqual(anon.status, 200)
  assert.notStrictEqual(anon.headers.get('etag'), etag)
  assert.strictEqual((await anon.json()).article.locked, true)
})

// WHY: two tabs signing in for the first time race on the insert; one gets a duplicate-key error and must be retried, not shown a 500
test('a duplicate-key error on the first sign-in upsert is retried once', async () => {
  const url = await serve()
  const original = User.findOneAndUpdate
  let calls = 0
  User.findOneAndUpdate = function (...args) {
    // WHY: only the googleSub upsert counts; the terms update runs through the same method later
    if (args[0] && args[0].googleSub) calls += 1
    if (calls === 1 && args[0] && args[0].googleSub) return Promise.reject(Object.assign(new Error('E11000 duplicate key'), { code: 11000 }))
    return original.apply(this, args)
  }
  try {
    const res = await signIn(url, 'good')
    assert.strictEqual(res.status, 200)
    assert.strictEqual(calls, 2)
  } finally {
    User.findOneAndUpdate = original
  }
})

// Intent: SameSite=Lax does not stop a sibling subdomain, so signing out everywhere with a wrong or missing Origin must be refused and must delete nothing
test('POST /v1/auth/signout-all with a wrong or missing Origin is 403 bad_origin and deletes no session', async () => {
  const url = await serve()
  const cookie = cookieOf(await signIn(url, 'good'))
  const user = await User.findOne({ googleSub: 'g-1' })
  const before = await Session.countDocuments({ userId: user._id })
  for (const headers of [{ Cookie: cookie, Origin: 'http://evil.example' }, { Cookie: cookie }]) {
    const res = await fetch(`${url}/v1/auth/signout-all`, { method: 'POST', headers })
    assert.strictEqual(res.status, 403)
    assert.deepStrictEqual(await res.json(), { error: 'bad_origin' })
  }
  assert.strictEqual(await Session.countDocuments({ userId: user._id }), before)
})

// Intent: the other cookie-changing POSTs get the same check, and without a configured origin they fail closed
test('sign-in and signout POSTs are refused with a wrong Origin or when no clientOrigin is configured', async () => {
  const url = await serve()
  const wrong = await fetch(`${url}/v1/auth/google`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', Origin: 'http://evil.example' },
    body: JSON.stringify({ credential: 'good', termsAccepted: TERMS_VERSION }),
  })
  assert.strictEqual(wrong.status, 403)
  assert.strictEqual(wrong.headers.get('set-cookie'), null)
  assert.strictEqual(await User.countDocuments({}), 0)
  assert.strictEqual((await fetch(`${url}/v1/auth/signout`, { method: 'POST', headers: { Origin: 'http://evil.example' } })).status, 403)

  const open = await serve({ clientOrigin: undefined })
  assert.strictEqual((await signIn(open, 'good')).status, 403)
})

// Intent: GET /config and GET /me are reads and must keep working without an Origin (a same-site GET carries none)
test('GET /v1/auth/config and /v1/auth/me need no Origin', async () => {
  const url = await serve()
  const cookie = cookieOf(await signIn(url, 'good'))
  assert.strictEqual((await fetch(`${url}/v1/auth/config`)).status, 200)
  assert.strictEqual((await fetch(`${url}/v1/auth/me`, { headers: { Cookie: cookie } })).status, 200)
})

// Intent: responses that carry the user's identity must never be cached; /config stays public and cacheable
test('auth responses with user data are no-store, and /config keeps its public cache', async () => {
  const url = await serve()
  const signedIn = await signIn(url, 'good')
  const cookie = cookieOf(signedIn)
  assert.strictEqual(signedIn.headers.get('cache-control'), 'no-store')
  assert.strictEqual((await fetch(`${url}/v1/auth/me`, { headers: { Cookie: cookie } })).headers.get('cache-control'), 'no-store')
  assert.strictEqual((await fetch(`${url}/v1/auth/me`)).headers.get('cache-control'), 'no-store')
  assert.strictEqual((await fetch(`${url}/v1/auth/signout-all`, { method: 'POST', headers: { Cookie: cookie, Origin: ORIGIN } })).headers.get('cache-control'), 'no-store')
  assert.strictEqual((await fetch(`${url}/v1/auth/signout`, { method: 'POST', headers: { Origin: ORIGIN } })).headers.get('cache-control'), 'no-store')
  assert.strictEqual((await fetch(`${url}/v1/auth/config`)).headers.get('cache-control'), 'public, max-age=300')
})

// WHY: anyone can post made-up credentials, so one address must be stopped before the verifier, while the other auth routes stay usable
// behind a shared address that has used up its sign-ins
test('sign-in is limited to 120 a minute per address, with Retry-After, and the other auth routes are not', async () => {
  let verified = 0
  const url = await serve({ verifyToken: async () => { verified += 1; throw new Error('bad token') } })
  // posts another website makes in a visitor's browser are refused before the count, or they would lock out the visitor's whole office
  const blind = await Promise.all(Array.from({ length: 121 }, async () => (await fetch(`${url}/v1/auth/google`, { method: 'POST', headers: { Origin: 'https://elsewhere.example' } })).status))
  assert.ok(blind.every((s) => s === 403))
  // 120 is the chosen limit, so all of these must still reach the verifier
  const statuses = await Promise.all(Array.from({ length: 120 }, async () => (await signIn(url, 'forged')).status))
  assert.ok(statuses.every((s) => s === 401))
  const refused = await signIn(url, 'forged')
  assert.strictEqual(refused.status, 429)
  // a client needs the wait, and it can never be longer than the one-minute window
  const wait = Number(refused.headers.get('retry-after'))
  assert.ok(wait >= 1 && wait <= 60)
  assert.strictEqual(refused.headers.get('cache-control'), 'no-store')
  assert.strictEqual(verified, 120)
  assert.strictEqual((await fetch(`${url}/v1/auth/config`)).status, 200)
  assert.strictEqual((await fetch(`${url}/v1/auth/me`)).status, 401)
  assert.strictEqual((await fetch(`${url}/v1/auth/signout`, { method: 'POST', headers: { Origin: ORIGIN } })).status, 204)
})

// WHY: cookie-parser makes an object out of a "j:" value, which used to reach the session hash and answer 500
test('a session cookie that is not a string counts as signed out', async () => {
  const url = await serve()
  const headers = { Cookie: 'tk_session=j:{"a":1}', Origin: ORIGIN }
  assert.strictEqual((await fetch(`${url}/v1/auth/me`, { headers })).status, 401)
  assert.strictEqual((await fetch(`${url}/v1/auth/signout-all`, { method: 'POST', headers })).status, 401)
  // sign-out must still succeed and remove the bad cookie, or the browser would keep sending it
  const out = await fetch(`${url}/v1/auth/signout`, { method: 'POST', headers })
  assert.strictEqual(out.status, 204)
  assert.match(out.headers.get('set-cookie'), /^tk_session=;.*Expires=Thu, 01 Jan 1970/)
})
