// tests: the stub problem routes
const { test } = require('node:test')
const assert = require('node:assert')
const { loadArticles } = require('../services/articleStore')
const createApp = require('../app')
const path = require('path')

// reuses the real articles so the app builds exactly as in production
const realDir = path.join(__dirname, '..', '..', 'content', 'articles')

// starts the app on a random port, so tests never clash with a running server
const serve = async () => {
  const app = createApp({ store: loadArticles(realDir), verifyToken: async () => ({}), jwtSecret: 'test', quiet: true })
  const server = await new Promise((resolve) => {
    const s = app.listen(0, () => resolve(s))
  })
  return { server, url: `http://127.0.0.1:${server.address().port}` }
}

test('problem routes', async (t) => {
  const { server, url } = await serve()
  t.after(() => server.close())

  // the list page must get cards only, and without signing in
  await t.test('list has summaries only', async () => {
    const res = await fetch(`${url}/problems`)
    assert.strictEqual(res.status, 200)
    const { problems } = await res.json()
    assert.deepStrictEqual(problems.map((p) => p.slug), ['order-status-updates', 'restaurant-search'])
    assert.deepStrictEqual(Object.keys(problems[0]).sort(), ['difficulty', 'slug', 'summary', 'title'])
  })

  // the frontend lists one difficulty at a time
  await t.test('?difficulty= filters', async () => {
    const { problems } = await (await fetch(`${url}/problems?difficulty=medium`)).json()
    assert.deepStrictEqual(problems.map((p) => p.slug), ['restaurant-search'])
  })

  // a typo should be an error, not a silently empty list
  await t.test('bad difficulty is 400', async () => {
    const res = await fetch(`${url}/problems?difficulty=nonsense`)
    assert.strictEqual(res.status, 400)
  })

  // the problem page needs the full statement and every section
  await t.test('one problem', async () => {
    const res = await fetch(`${url}/problems/order-status-updates`)
    assert.strictEqual(res.status, 200)
    const { problem } = await res.json()
    assert.strictEqual(problem.slug, 'order-status-updates')
    assert.ok(problem.requirements.length > 0 && problem.examples.length > 0)
  })

  // missing problems must be a JSON 404 the frontend can show, not an HTML error page
  await t.test('unknown slug is 404', async () => {
    const res = await fetch(`${url}/problems/ghost`)
    assert.strictEqual(res.status, 404)
    assert.deepStrictEqual(await res.json(), { error: 'Problem not found' })
  })
})
