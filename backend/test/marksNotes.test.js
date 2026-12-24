// tests: the bookmark and note routes (/v1/me/marks and /v1/me/notes) with an in-memory MongoDB
const { test, before, beforeEach } = require('node:test')
const assert = require('node:assert')
const Mark = require('../models/Mark')
const Note = require('../models/Note')
const { MAX_NOTE_LENGTH } = require('../models/Note')
const User = require('../models/User')
const { problemStore, useDatabase, serveApp, signIn, call } = require('./helpers')

const servers = useDatabase()
// the shared helper does not know these two collections: build their unique indexes and empty them here, so no test sees another's rows
before(() => Promise.all([Mark.init(), Note.init()]))
beforeEach(() => Promise.all([Mark.deleteMany({}), Note.deleteMany({})]))
const serve = (options) => serveApp(servers, options)

// two real problems, so order and per-slug behaviour are visible
const A = 'restaurant-search'
const B = 'order-status-updates'
const mark = (url, cookie, slug) => call(url, 'PUT', `/marks/${slug}`, { cookie })
const putNote = (url, cookie, slug, text) => call(url, 'PUT', `/notes/${slug}`, { cookie, body: { text } })
const marks = async (url, cookie) => (await (await call(url, 'GET', '/marks', { cookie })).json()).marks
const notes = async (url, cookie) => (await (await call(url, 'GET', '/notes', { cookie })).json()).notes
// the same database behind content that lacks problem A, as after a content change and redeploy
const serveWithoutA = () => serve({ problemStore: { ...problemStore, bySlug: new Map([[B, problemStore.bySlug.get(B)]]) } })

// every route, so the guard tests cannot miss one
const ROUTES = [['GET', '/marks'], ['PUT', `/marks/${A}`], ['DELETE', `/marks/${A}`], ['GET', '/notes'], ['PUT', `/notes/${A}`]]

// Intent: bookmarks and notes are personal, so a signed-out caller gets nothing and stores nothing
test('every route is 401 when signed out', async () => {
  const url = await serve()
  for (const [method, route] of ROUTES) {
    const res = await call(url, method, route, method === 'PUT' ? { body: { text: 'x' } } : {})
    assert.strictEqual(res.status, 401, `${method} ${route}`)
  }
})

// Intent: a forged cross-site request must not write
test('writes with a bad or missing Origin are 403', async () => {
  const url = await serve()
  const cookie = await signIn(url)
  for (const [method, route] of ROUTES.filter(([m]) => m !== 'GET')) {
    for (const origin of ['http://evil.example', null]) {
      const res = await call(url, method, route, { cookie, origin, ...(method === 'PUT' && { body: { text: 'x' } }) })
      assert.strictEqual(res.status, 403, `${method} ${route}`)
    }
  }
  assert.strictEqual(await Mark.countDocuments({}) + await Note.countDocuments({}), 0)
})

// Intent: personal data must never be cached
test('every route answers no-store', async () => {
  const url = await serve()
  const cookie = await signIn(url)
  for (const [method, route] of ROUTES) {
    const res = await call(url, method, route, { cookie, ...(route.startsWith('/notes/') && { body: { text: 'x' } }) })
    assert.ok(res.ok, `${method} ${route}`)
    assert.strictEqual(res.headers.get('cache-control'), 'no-store')
  }
})

// Intent: the list keeps the order the reader built it in, and a repeat click must not reorder it
test('marks list oldest first and a repeat keeps the first time', async () => {
  const url = await serve()
  const cookie = await signIn(url)
  assert.deepStrictEqual(await marks(url, cookie), [])
  assert.strictEqual((await mark(url, cookie, A)).status, 204)
  const first = (await Mark.findOne({ slug: A }).lean()).at
  await new Promise((resolve) => setTimeout(resolve, 5))
  await mark(url, cookie, B)
  assert.strictEqual((await mark(url, cookie, A)).status, 204)
  assert.deepStrictEqual(await marks(url, cookie), [A, B])
  assert.deepStrictEqual((await Mark.findOne({ slug: A }).lean()).at, first)
  assert.strictEqual(await Mark.countDocuments({}), 2)
})

// Intent: unmarking is safe to repeat
test('a mark can be removed, twice', async () => {
  const url = await serve()
  const cookie = await signIn(url)
  await mark(url, cookie, A)
  for (let i = 0; i < 2; i += 1) assert.strictEqual((await call(url, 'DELETE', `/marks/${A}`, { cookie })).status, 204)
  assert.deepStrictEqual(await marks(url, cookie), [])
})

// Intent: no rows for content that does not exist, including names every object has; junk slugs are refused
test('unknown and malformed slugs are 404', async () => {
  const url = await serve()
  const cookie = await signIn(url)
  for (const slug of ['ghost', 'constructor', '__proto__']) {
    for (const res of [await mark(url, cookie, slug), await putNote(url, cookie, slug, 'x')]) {
      assert.strictEqual(res.status, 404, slug)
      assert.deepStrictEqual(await res.json(), { error: 'Problem not found' })
    }
  }
  // the shape is checked before the body, so a bad URL is 404 whatever was sent
  assert.strictEqual((await putNote(url, cookie, '__proto__', 7)).status, 404)
  assert.strictEqual((await call(url, 'DELETE', '/marks/__proto__', { cookie })).status, 404)
  assert.strictEqual((await call(url, 'DELETE', '/marks/ghost', { cookie })).status, 204)
  assert.strictEqual(await Mark.countDocuments({}) + await Note.countDocuments({}), 0)
})

// Intent: a removed problem is hidden from both lists, and the reader can still clear what they saved on it
test('removed problems are hidden but can be cleared', async () => {
  const url = await serve()
  const cookie = await signIn(url)
  await mark(url, cookie, A)
  await putNote(url, cookie, A, 'old')
  const smaller = await serveWithoutA()
  const later = await signIn(smaller)
  assert.deepStrictEqual(await marks(smaller, later), [])
  assert.deepStrictEqual(await notes(smaller, later), {})
  assert.strictEqual((await putNote(smaller, later, A, 'new')).status, 404)
  assert.strictEqual((await Note.findOne({}).lean()).text, 'old')
  const cleared = await putNote(smaller, later, A, '')
  assert.strictEqual(cleared.status, 200)
  assert.deepStrictEqual(await cleared.json(), { text: '', updatedAt: null })
  assert.strictEqual((await call(smaller, 'DELETE', `/marks/${A}`, { cookie: later })).status, 204)
  assert.strictEqual(await Mark.countDocuments({}) + await Note.countDocuments({}), 0)
})

// Intent: what the reader typed comes back exactly, a later save replaces it, and blank text removes it
test('a note is stored as sent, replaced, listed and deleted by blank text', async () => {
  const url = await serve()
  const cookie = await signIn(url)
  assert.deepStrictEqual(await notes(url, cookie), {})
  await putNote(url, cookie, A, 'first')
  const res = await putNote(url, cookie, A, '  indented\n\n')
  assert.strictEqual(res.status, 200)
  const body = await res.json()
  assert.strictEqual(body.text, '  indented\n\n')
  assert.ok(Date.parse(body.updatedAt))
  assert.deepStrictEqual(await notes(url, cookie), { [A]: body })
  assert.strictEqual(await Note.countDocuments({}), 1)
  assert.deepStrictEqual(await (await putNote(url, cookie, A, ' \n\t ')).json(), { text: '', updatedAt: null })
  assert.deepStrictEqual(await notes(url, cookie), {})
})

// Intent: a bad or missing body is the client's error, named after the field, never a 500
test('a note without string text is 400', async () => {
  const url = await serve()
  const cookie = await signIn(url)
  for (const options of [{}, { body: {} }, { body: { text: 7 } }, { body: { text: null } }, { body: { text: ['x'] } }]) {
    const res = await call(url, 'PUT', `/notes/${A}`, { cookie, ...options })
    assert.strictEqual(res.status, 400)
    assert.deepStrictEqual(await res.json(), { error: 'text must be a string' })
  }
})

// Intent: the limit must be reachable through the default body parser even when every character escapes to six bytes
test('the longest worst-case note passes and one more character is 400', async () => {
  const url = await serve()
  const cookie = await signIn(url)
  const longest = '\u0001'.repeat(MAX_NOTE_LENGTH)
  assert.strictEqual(MAX_NOTE_LENGTH, 16000)
  const ok = await putNote(url, cookie, A, longest)
  assert.strictEqual(ok.status, 200)
  assert.strictEqual((await ok.json()).text, longest)
  const over = await putNote(url, cookie, A, `${longest}\u0001`)
  assert.strictEqual(over.status, 400)
  assert.deepStrictEqual(await over.json(), { error: 'text must be at most 16000 characters' })
})

// Intent: one reader must never see or remove another's marks and notes
test('marks and notes are per user', async () => {
  const url = await serve()
  const ada = await signIn(url, 'good-1')
  const bob = await signIn(url, 'good-2')
  await mark(url, ada, A)
  await putNote(url, ada, A, 'mine')
  assert.deepStrictEqual(await marks(url, bob), [])
  assert.deepStrictEqual(await notes(url, bob), {})
  await call(url, 'DELETE', `/marks/${A}`, { cookie: bob })
  await putNote(url, bob, A, '')
  assert.deepStrictEqual(await marks(url, ada), [A])
  assert.strictEqual((await notes(url, ada))[A].text, 'mine')
})

// Intent: a runaway loop on these routes is stopped like any other write
test('writes past the limit are 429', async () => {
  const url = await serve({ meWriteLimit: 2 })
  const cookie = await signIn(url)
  await mark(url, cookie, A)
  await putNote(url, cookie, A, 'x')
  assert.strictEqual((await mark(url, cookie, B)).status, 429)
  assert.strictEqual((await putNote(url, cookie, A, 'y')).status, 429)
  // reads are not limited
  assert.strictEqual((await call(url, 'GET', '/marks', { cookie })).status, 200)
})

// Intent: a save that races an account deletion must not leave a row behind the deletion
test('a save for a user deleted mid-request leaves no row and answers 401', async (t) => {
  const url = await serve()
  const original = User.exists
  t.mock.method(User, 'exists', async function (...args) {
    await User.deleteMany({})
    return original.apply(this, args)
  })
  for (const save of [(c) => mark(url, c, A), (c) => putNote(url, c, A, 'late')]) {
    const res = await save(await signIn(url))
    assert.strictEqual(res.status, 401)
    assert.deepStrictEqual(await res.json(), { error: 'Signed out' })
  }
  assert.strictEqual(await Mark.countDocuments({}) + await Note.countDocuments({}), 0)
})
