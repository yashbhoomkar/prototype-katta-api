// tests: article store (validation, fail fast) and the article routes
const { test } = require('node:test')
const assert = require('node:assert')
const fs = require('fs')
const os = require('os')
const path = require('path')
const { loadArticles } = require('../services/articleStore')
const createApp = require('../app')

const realDir = path.join(__dirname, '..', '..', 'content', 'articles')
const sample = JSON.parse(fs.readFileSync(path.join(realDir, 'concept', 'caching.json'), 'utf8'))

// writes { 'concept/x.json': obj } into a temp dir and returns it
const makeDir = (files) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'katta-content-'))
  for (const [file, obj] of Object.entries(files)) {
    fs.mkdirSync(path.join(dir, path.dirname(file)), { recursive: true })
    fs.writeFileSync(path.join(dir, file), typeof obj === 'string' ? obj : JSON.stringify(obj))
  }
  return dir
}

const withChange = (change) => ({ ...sample, ...change })

test('every article in the real content dir is valid and loads', () => {
  const store = loadArticles(realDir)
  assert.ok(store.list.length >= 1)
  const entry = store.bySlug.get('caching')
  assert.ok(entry.readingMinutes >= 1)
  assert.match(entry.etag, /^"[0-9a-f]{40}"$/)
  assert.strictEqual(JSON.parse(entry.json).article.slug, 'caching')
})

test('sorts by series', () => {
  const dir = makeDir({
    'concept/caching.json': sample,
    'concept/queues.json': withChange({ slug: 'queues', series: '01.02' }),
  })
  assert.deepStrictEqual(loadArticles(dir).list.map((a) => a.slug), ['queues', 'caching'])
})

const failures = {
  'slug breaks the regex': { 'concept/Bad_Slug.json': withChange({ slug: 'Bad_Slug' }) },
  'slug differs from the file name': { 'concept/caching.json': withChange({ slug: 'other' }) },
  'type differs from the folder': { 'component/caching.json': sample },
  'missing title': { 'concept/caching.json': withChange({ title: undefined }) },
  'bad updated date': { 'concept/caching.json': withChange({ updated: '13/12/2026' }) },
  'too few takeaways': { 'concept/caching.json': withChange({ takeaways: ['a', 'b'] }) },
  'too many takeaways': { 'concept/caching.json': withChange({ takeaways: ['a', 'b', 'c', 'd', 'e', 'f'] }) },
  'unknown block type': {
    'concept/caching.json': withChange({ sections: [{ heading: 'H', blocks: [{ t: 'video' }] }] }),
  },
  'related slug does not exist': {
    'concept/caching.json': withChange({ related: { before: [], next: ['ghost'] } }),
  },
  'invalid JSON': { 'concept/caching.json': '{ nope' },
}
for (const [name, files] of Object.entries(failures)) {
  test(`fails fast: ${name}`, () => {
    assert.throws(() => loadArticles(makeDir(files)), /Article load failed/)
  })
}

test('fails fast with every error listed', () => {
  const dir = makeDir({
    'concept/caching.json': withChange({ title: '', takeaways: [] }),
    'concept/other.json': withChange({ slug: 'wrong' }),
  })
  try {
    loadArticles(dir)
    assert.fail('should have thrown')
  } catch (err) {
    assert.match(err.message, /caching\.json: title/)
    assert.match(err.message, /caching\.json: takeaways/)
    assert.match(err.message, /other\.json: slug/)
  }
})

test('fails when the content dir is missing', () => {
  assert.throws(() => loadArticles('/no/such/dir'), /content directory not found/)
})

// the routes, on a real port with the global fetch
const serve = async () => {
  const dir = makeDir({
    'concept/caching.json': sample,
    'design/url-shortener.json': withChange({ slug: 'url-shortener', type: 'design', series: '02.01' }),
  })
  const app = createApp({ store: loadArticles(dir), verifyToken: async () => ({}), jwtSecret: 'test', quiet: true })
  const server = await new Promise((resolve) => {
    const s = app.listen(0, () => resolve(s))
  })
  return { server, url: `http://127.0.0.1:${server.address().port}` }
}

test('article routes', async (t) => {
  const { server, url } = await serve()
  t.after(() => server.close())

  await t.test('list has summaries only, with cache headers', async () => {
    const res = await fetch(`${url}/articles`)
    assert.strictEqual(res.status, 200)
    assert.strictEqual(res.headers.get('cache-control'), 'public, max-age=300, stale-while-revalidate=86400')
    const { articles } = await res.json()
    assert.deepStrictEqual(articles.map((a) => a.slug), ['url-shortener', 'caching'])
    assert.deepStrictEqual(
      Object.keys(articles[0]).sort(),
      ['dek', 'readingMinutes', 'series', 'slug', 'title', 'type', 'updated']
    )
  })

  await t.test('?type= filters', async () => {
    const { articles } = await (await fetch(`${url}/articles?type=concept`)).json()
    assert.deepStrictEqual(articles.map((a) => a.slug), ['caching'])
  })

  await t.test('bad type is 400', async () => {
    const res = await fetch(`${url}/articles?type=nonsense`)
    assert.strictEqual(res.status, 400)
  })

  await t.test('one article', async () => {
    const res = await fetch(`${url}/articles/caching`)
    assert.strictEqual(res.status, 200)
    assert.ok(res.headers.get('etag'))
    const { article } = await res.json()
    assert.strictEqual(article.slug, 'caching')
    assert.ok(article.sections.length > 0)
  })

  await t.test('unknown slug is 404', async () => {
    const res = await fetch(`${url}/articles/ghost`)
    assert.strictEqual(res.status, 404)
    assert.deepStrictEqual(await res.json(), { error: 'Article not found' })
  })

  await t.test('If-None-Match gives 304', async () => {
    for (const path of ['/articles/caching', '/articles']) {
      const first = await fetch(url + path)
      const etag = first.headers.get('etag')
      const second = await fetch(url + path, { headers: { 'If-None-Match': etag } })
      assert.strictEqual(second.status, 304)
      assert.strictEqual(second.headers.get('etag'), etag)
    }
  })

  await t.test('hello-world still works', async () => {
    const res = await fetch(`${url}/hello-world`)
    assert.deepStrictEqual(await res.json(), { message: 'Hello, World!' })
  })
})
