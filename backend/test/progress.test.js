// tests: the progress routes (GET /v1/me/progress and the per-kind PUT/DELETE) with an in-memory MongoDB
const { test } = require('node:test')
const assert = require('node:assert')
const Progress = require('../models/Progress')
const User = require('../models/User')
const { store, problemStore, useDatabase, serveApp, signIn, call } = require('./helpers')

const servers = useDatabase()
// what every progress read carries for a reader with no old-judge submissions, and the same for one problem's read: the old marks are always in the shape
const NO_MARKS = { accepted: {}, solvedWithSolution: [], hldAccepted: {} }
const NO_MARK = { acceptedAt: null, solvedWithSolution: false, hldAcceptedAt: null }
const serve = (options) => serveApp(servers, options)

const putArticle = (url, cookie, slug, body) => call(url, 'PUT', `/progress/articles/${slug}`, { cookie, body })
const putProblem = (url, cookie, slug, body) => call(url, 'PUT', `/progress/problems/${slug}`, { cookie, body })
const getAll = async (url, cookie) => (await call(url, 'GET', '/progress', { cookie })).json()

// Intent: the ticks belong to a person, so a signed-out caller gets nothing
test('progress routes are 401 when signed out', async () => {
  const url = await serve()
  assert.strictEqual((await call(url, 'GET', '/progress')).status, 401)
  assert.strictEqual((await call(url, 'PUT', '/progress/articles/caching', { body: { status: 'read' } })).status, 401)
  assert.strictEqual((await call(url, 'DELETE', '/progress/articles/caching')).status, 401)
})

// Intent: a new reader's lists must render with no ticks, not fail on a missing shape
test('GET is two empty maps for a new reader', async () => {
  const url = await serve()
  const cookie = await signIn(url)
  assert.deepStrictEqual(await getAll(url, cookie), { articles: {}, problems: {}, ...NO_MARKS })
})

// Intent: the article tick: PUT, read it back in the one-call shape, undo it
test('an article can be marked read, listed and unmarked', async () => {
  const url = await serve()
  const cookie = await signIn(url)
  const before = Date.now()
  const put = await putArticle(url, cookie, 'caching', { status: 'read' })
  assert.strictEqual(put.status, 200)
  const body = await put.json()
  assert.strictEqual(body.status, 'read')
  assert.ok(Date.parse(body.at) >= before - 1000)

  assert.deepStrictEqual(await getAll(url, cookie), { articles: { caching: body }, problems: {}, ...NO_MARKS })

  assert.strictEqual((await call(url, 'DELETE', '/progress/articles/caching', { cookie })).status, 204)
  assert.deepStrictEqual(await getAll(url, cookie), { articles: {}, problems: {}, ...NO_MARKS })
  // undo is safe to repeat (a double click or a retry)
  assert.strictEqual((await call(url, 'DELETE', '/progress/articles/caching', { cookie })).status, 204)
})

// Intent: the problem tick has two statuses and the later PUT wins, so "Mark as solved" and an explicit change both work
test('a problem can be attempted, then solved, listed and unmarked', async () => {
  const url = await serve()
  const cookie = await signIn(url)
  assert.strictEqual((await (await putProblem(url, cookie, 'restaurant-search', { status: 'attempted' })).json()).status, 'attempted')
  const solved = await (await putProblem(url, cookie, 'restaurant-search', { status: 'solved' })).json()
  assert.strictEqual(solved.status, 'solved')
  assert.strictEqual(await Progress.countDocuments({}), 1)
  assert.deepStrictEqual(await getAll(url, cookie), { articles: {}, problems: { 'restaurant-search': solved }, ...NO_MARKS })

  assert.strictEqual((await call(url, 'DELETE', '/progress/problems/restaurant-search', { cookie })).status, 204)
  assert.deepStrictEqual(await getAll(url, cookie), { articles: {}, problems: {}, ...NO_MARKS })
})

// Intent: articles and problems have separate statuses: "solved" on an article, or "read" on a problem, is a client bug
test('a status that does not fit the kind is 400', async () => {
  const url = await serve()
  const cookie = await signIn(url)
  for (const res of [
    await putArticle(url, cookie, 'caching', { status: 'solved' }),
    await putArticle(url, cookie, 'caching', {}),
    await putArticle(url, cookie, 'caching'),
    await putProblem(url, cookie, 'restaurant-search', { status: 'read' }),
    await putProblem(url, cookie, 'restaurant-search', { status: 7 }),
  ]) {
    assert.strictEqual(res.status, 400)
    assert.match((await res.json()).error, /^status must be one of/)
  }
  assert.strictEqual(await Progress.countDocuments({}), 0)
})

// Intent: ticks for content that doesn't exist would fill the lists with ghosts
test('an unknown slug is 404 with the kind in the message', async () => {
  const url = await serve()
  const cookie = await signIn(url)
  const article = await putArticle(url, cookie, 'ghost', { status: 'read' })
  assert.strictEqual(article.status, 404)
  assert.deepStrictEqual(await article.json(), { error: 'Article not found' })
  const problem = await putProblem(url, cookie, 'ghost', { status: 'solved' })
  assert.strictEqual(problem.status, 404)
  assert.deepStrictEqual(await problem.json(), { error: 'Problem not found' })
  assert.strictEqual(await Progress.countDocuments({}), 0)
})

// Intent: the kind in the delete URL is a fixed pair; anything else is just a wrong URL
test('DELETE with a bad kind is 404 Not found', async () => {
  const url = await serve()
  const cookie = await signIn(url)
  // constructor, toString and __proto__ exist on every object, so a plain lookup would let them through
  for (const kind of ['article', 'users', 'workspaces', 'constructor', 'toString', '__proto__']) {
    const res = await call(url, 'DELETE', `/progress/${kind}/caching`, { cookie })
    assert.strictEqual(res.status, 404)
    assert.deepStrictEqual(await res.json(), { error: 'Not found' })
  }
})

// Intent: a slug removed from the content must not show a tick on nothing; the row is kept in case the slug comes back
test('GET skips ticks whose slug no longer exists in the stores', async () => {
  const url = await serve()
  const cookie = await signIn(url)
  await putArticle(url, cookie, 'caching', { status: 'read' })
  await putProblem(url, cookie, 'restaurant-search', { status: 'solved' })
  await putProblem(url, cookie, 'order-status-updates', { status: 'attempted' })

  // the same database seen by an app whose content lacks those slugs (as after a content change and redeploy)
  const smaller = await serve({
    store: { ...store, bySlug: new Map(), list: [] },
    problemStore: { ...problemStore, bySlug: new Map([['order-status-updates', problemStore.bySlug.get('order-status-updates')]]) },
  })
  const cookie2 = await signIn(smaller)
  assert.deepStrictEqual(await getAll(smaller, cookie2), {
    articles: {},
    problems: { 'order-status-updates': { status: 'attempted', at: (await getAll(url, cookie)).problems['order-status-updates'].at } },
    ...NO_MARKS,
  })
  assert.strictEqual(await Progress.countDocuments({}), 3)
})

// Intent: one reader's ticks must never appear for another
test('progress is per user', async () => {
  const url = await serve()
  const a = await signIn(url, 'good')
  const b = await signIn(url, 'good-2')
  await putArticle(url, a, 'caching', { status: 'read' })
  assert.deepStrictEqual(await getAll(url, b), { articles: {}, problems: {}, ...NO_MARKS })
  // b's undo must not remove a's tick
  await call(url, 'DELETE', '/progress/articles/caching', { cookie: b })
  assert.strictEqual(Object.keys((await getAll(url, a)).articles).length, 1)
})

// Intent: writes need our own frontend's Origin, like every other /v1/me write
test('PUT and DELETE with a bad Origin are 403', async () => {
  const url = await serve()
  const cookie = await signIn(url)
  const put = await call(url, 'PUT', '/progress/articles/caching', { cookie, origin: 'http://evil.example', body: { status: 'read' } })
  assert.strictEqual(put.status, 403)
  assert.strictEqual((await call(url, 'DELETE', '/progress/articles/caching', { cookie, origin: null })).status, 403)
  assert.strictEqual(await Progress.countDocuments({}), 0)
})

// Intent: a tick written for a user deleted mid-request must be removed again and the client told it is signed out
test('a PUT for a user deleted mid-request removes its tick and answers 401', async (t) => {
  const url = await serve()
  const cookie = await signIn(url)
  const original = User.exists
  t.mock.method(User, 'exists', async function (...args) {
    await User.deleteMany({})
    return original.apply(this, args)
  })
  const res = await putArticle(url, cookie, 'caching', { status: 'read' })
  assert.strictEqual(res.status, 401)
  assert.deepStrictEqual(await res.json(), { error: 'Signed out' })
  assert.strictEqual(await Progress.countDocuments({}), 0)
})

// Intent: the single status read is personal like the rest of /me, so a signed-out caller gets nothing
test('GET /progress/problems/:slug is 401 when signed out', async () => {
  const url = await serve()
  assert.strictEqual((await call(url, 'GET', '/progress/problems/restaurant-search')).status, 401)
})

// Intent: a typo in the slug must be told apart from "not ticked yet", so the page never shows a tick slot for a problem that does not exist
test('GET /progress/problems/:slug is 404 for an unknown problem', async () => {
  const url = await serve()
  const cookie = await signIn(url)
  const res = await call(url, 'GET', '/progress/problems/ghost', { cookie })
  assert.strictEqual(res.status, 404)
  assert.deepStrictEqual(await res.json(), { error: 'Problem not found' })
})

// Intent: before any tick the answer is { status: null } (the normal state of a new problem), then the PUT's own { status, at } after it,
// and an untick returns it to null; a GET needs no Origin (reads are not state changes) and is never cached (it is personal)
test('GET /progress/problems/:slug follows the tick, needs no Origin and is no-store', async () => {
  const url = await serve()
  const cookie = await signIn(url)
  const read = (origin) => call(url, 'GET', '/progress/problems/restaurant-search', { cookie, origin })

  const empty = await read(null)
  assert.strictEqual(empty.status, 200)
  assert.strictEqual(empty.headers.get('cache-control'), 'no-store')
  assert.deepStrictEqual(await empty.json(), { status: null, ...NO_MARK })

  const put = await (await putProblem(url, cookie, 'restaurant-search', { status: 'attempted' })).json()
  assert.deepStrictEqual(await (await read(null)).json(), { ...put, ...NO_MARK })
  const solved = await (await putProblem(url, cookie, 'restaurant-search', { status: 'solved' })).json()
  assert.deepStrictEqual(await (await read(null)).json(), { ...solved, ...NO_MARK })

  await call(url, 'DELETE', '/progress/problems/restaurant-search', { cookie })
  assert.deepStrictEqual(await (await read(null)).json(), { status: null, ...NO_MARK })
})

// Intent: one reader's tick must never show on another's page, and a tick on another problem or an article must not leak into this one
test('GET /progress/problems/:slug is per user and per problem', async () => {
  const url = await serve()
  const ada = await signIn(url, 'good-1')
  const bob = await signIn(url, 'good-2')
  await putProblem(url, ada, 'restaurant-search', { status: 'solved' })
  await putArticle(url, ada, 'caching', { status: 'read' })
  assert.deepStrictEqual(await (await call(url, 'GET', '/progress/problems/restaurant-search', { cookie: bob })).json(), { status: null, ...NO_MARK })
  assert.deepStrictEqual(await (await call(url, 'GET', '/progress/problems/order-status-updates', { cookie: ada })).json(), { status: null, ...NO_MARK })
  assert.strictEqual((await (await call(url, 'GET', '/progress/problems/restaurant-search', { cookie: ada })).json()).status, 'solved')
})
