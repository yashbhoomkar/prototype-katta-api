// tests: article store (validation, fail fast) and the article routes
const { test } = require('node:test')
const assert = require('node:assert')
const fs = require('fs')
const os = require('os')
const path = require('path')
const { loadArticles } = require('../services/articleStore')
const { loadProblems } = require('../services/problemStore')
const { loadComponents } = require('../services/componentStore')
const createApp = require('../app')

// the real content is the fixture, so a bad article committed to git fails the tests too
const realDir = path.join(__dirname, '..', '..', 'content', 'articles')
// the app needs a problem store to be built (the /v1/me routes use it), though these tests never touch problems
const realProblemsDir = path.join(__dirname, '..', '..', 'content', 'problems')
const componentStore = loadComponents(path.join(__dirname, '..', '..', 'content', 'components.json'))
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

// one-field tweaks of a known-good article keep each failure case about a single rule
const withChange = (change) => ({ ...sample, ...change })

// guards the deploy: if any committed article is invalid, startup would fail in production
test('every article in the real content dir is valid and loads', () => {
  const store = loadArticles(realDir)
  assert.ok(store.list.length >= 1)
  const entry = store.bySlug.get('caching')
  assert.ok(entry.readingMinutes >= 1)
  assert.match(entry.etag, /^"[0-9a-f]{40}"$/)
  assert.strictEqual(JSON.parse(entry.json).article.slug, 'caching')
})

// series order is the reading path, so it must beat file or alphabetical order
test('sorts by series', () => {
  const dir = makeDir({
    'concept/caching.json': sample,
    'concept/queues.json': withChange({ slug: 'queues', series: '01.02' }),
  })
  assert.deepStrictEqual(loadArticles(dir).list.map((a) => a.slug), ['queues', 'caching'])
})

// one case per validation rule, so each rule is proven to stop the deploy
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
// generated from the table above so adding a rule means adding one line
for (const [name, files] of Object.entries(failures)) {
  test(`fails fast: ${name}`, () => {
    assert.throws(() => loadArticles(makeDir(files)), /Article load failed/)
  })
}

// reviewers need all problems at once, not one per deploy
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

// a wrong CONTENT_DIR must not boot an empty-but-healthy site
test('fails when the content dir is missing', () => {
  assert.throws(() => loadArticles('/no/such/dir'), /content directory not found/)
})

// real port plus global fetch, because the 304 logic depends on the headers fetch actually sends
// the routes, on a real port with the global fetch
const serve = async () => {
  const dir = makeDir({
    'concept/caching.json': sample,
    'design/url-shortener.json': withChange({ slug: 'url-shortener', type: 'design', series: '02.01' }),
  })
  const app = createApp({ store: loadArticles(dir), problemStore: loadProblems(realProblemsDir, loadArticles(realDir)), componentStore, verifyToken: async () => ({}), sessionSecret: 'test', quiet: true })
  const server = await new Promise((resolve) => {
    const s = app.listen(0, () => resolve(s))
  })
  return { server, url: `http://127.0.0.1:${server.address().port}` }
}

test('article routes', async (t) => {
  const { server, url } = await serve()
  t.after(() => server.close())

  // pins the public Cache-Control value, since the CDN depends on it
  await t.test('list has summaries only, with cache headers', async () => {
    const res = await fetch(`${url}/v1/articles`)
    assert.strictEqual(res.status, 200)
    assert.strictEqual(res.headers.get('cache-control'), 'public, max-age=300, stale-while-revalidate=86400')
    const { articles } = await res.json()
    assert.deepStrictEqual(articles.map((a) => a.slug), ['url-shortener', 'caching'])
    assert.deepStrictEqual(
      Object.keys(articles[0]).sort(),
      ['dek', 'readingMinutes', 'series', 'slug', 'title', 'type', 'updated']
    )
  })

  // the frontend lists one type per page
  await t.test('?type= filters', async () => {
    const { articles } = await (await fetch(`${url}/v1/articles?type=concept`)).json()
    assert.deepStrictEqual(articles.map((a) => a.slug), ['caching'])
  })

  // a typo should be an error, not a silently empty list
  await t.test('bad type is 400', async () => {
    const res = await fetch(`${url}/v1/articles?type=nonsense`)
    assert.strictEqual(res.status, 400)
  })

  // the detail page needs the full body and an ETag to revalidate
  await t.test('one article', async () => {
    const res = await fetch(`${url}/v1/articles/caching`)
    assert.strictEqual(res.status, 200)
    assert.ok(res.headers.get('etag'))
    const { article } = await res.json()
    assert.strictEqual(article.slug, 'caching')
    assert.ok(article.sections.length > 0)
  })

  // missing articles must be a JSON 404 the frontend can show, not an HTML error page
  await t.test('unknown slug is 404', async () => {
    const res = await fetch(`${url}/v1/articles/ghost`)
    assert.strictEqual(res.status, 404)
    assert.deepStrictEqual(await res.json(), { error: 'Article not found' })
  })

  // proves our own If-None-Match comparison works with fetch (which breaks req.fresh)
  await t.test('If-None-Match gives 304', async () => {
    for (const path of ['/v1/articles/caching', '/v1/articles']) {
      const first = await fetch(url + path)
      const etag = first.headers.get('etag')
      const second = await fetch(url + path, { headers: { 'If-None-Match': etag } })
      assert.strictEqual(second.status, 304)
      assert.strictEqual(second.headers.get('etag'), etag)
    }
  })

  // the deploy's health check and rollback depend on this exact shape
  await t.test('health reports ok and the article count', async () => {
    const res = await fetch(`${url}/health`)
    assert.strictEqual(res.status, 200)
    assert.deepStrictEqual(await res.json(), { status: 'ok', articles: 2 })
  })
})

// Intent: every API route moved under /v1 (API-DESIGN rule 1); the old paths must be the JSON 404, not silently still served
test('old unprefixed API paths are 404, and /v1 serves them', async () => {
  const { server, url } = await serve()
  try {
    for (const path of ['/articles', '/articles/caching', '/problems', '/site', '/auth/config', '/me']) {
      const res = await fetch(url + path)
      assert.strictEqual(res.status, 404, path)
      assert.deepStrictEqual(await res.json(), { error: 'Not found' })
    }
    assert.strictEqual((await fetch(`${url}/v1/articles`)).status, 200)
    assert.strictEqual((await fetch(`${url}/v1/auth/config`)).status, 200)
  } finally {
    server.close()
  }
})

// Intent: the deploy workflow curls /health at the root, so it must stay unprefixed (it is infrastructure, not the API)
test('/health stays at the root and is not under /v1', async () => {
  const { server, url } = await serve()
  try {
    assert.strictEqual((await fetch(`${url}/health`)).status, 200)
    assert.strictEqual((await fetch(`${url}/v1/health`)).status, 404)
  } finally {
    server.close()
  }
})

// the deploy waits for its own release name, so /health must echo it when the server is given one
test('health includes the release when set', async () => {
  const dir = makeDir({ 'concept/caching.json': sample })
  const app = createApp({ store: loadArticles(dir), problemStore: loadProblems(realProblemsDir, loadArticles(realDir)), componentStore, verifyToken: async () => ({}), sessionSecret: 'test', quiet: true, release: '20261213T000000Z-abc1234' })
  const server = await new Promise((resolve) => {
    const s = app.listen(0, () => resolve(s))
  })
  try {
    const res = await fetch(`http://127.0.0.1:${server.address().port}/health`)
    assert.deepStrictEqual(await res.json(), { status: 'ok', articles: 1, release: '20261213T000000Z-abc1234' })
  } finally {
    server.close()
  }
})

// WHY: one valid and one invalid shape per block type, so each field schema is proven to accept the spec shape and reject a broken one
const { validateBlocks } = require('../models/blocks')
const blockCases = {
  p: [{ t: 'p', x: 'text' }, { t: 'p', text: 'old field name' }],
  h3: [{ t: 'h3', x: 'text' }, { t: 'h3', x: '' }],
  list: [{ t: 'list', items: ['a', 'b'], ordered: true }, { t: 'list', items: [] }],
  code: [{ t: 'code', lang: 'sql', x: 'select 1' }, { t: 'code', x: 'no lang' }],
  figure: [{ t: 'figure', src: '/figures/a.svg', alt: 'a', caption: 'c' }, { t: 'figure', src: 'javascript:alert(1)', alt: 'a' }],
  table: [{ t: 'table', columns: ['a', 'b'], rows: [['1', '2']] }, { t: 'table', columns: ['a', 'b'], rows: [['1']] }],
  numbers: [{ t: 'numbers', items: [{ label: 'l', value: 'v', note: 'n' }] }, { t: 'numbers', items: [{ label: 'l' }] }],
  pitfall: [{ t: 'pitfall', title: 't', x: 'text' }, { t: 'pitfall', x: 'no title' }],
  options: [
    { t: 'options', question: 'q', options: [{ name: 'n', how: 'h', pros: ['p'], cons: ['c'], cloud: 'x' }], pick: 'n', why: 'w' },
    { t: 'options', question: 'q', options: [{ name: 'n', how: 'h', pros: 'not a list', cons: [] }], pick: 'n', why: 'w' },
  ],
  lab: [{ t: 'lab', problem: 'restaurant-search', x: 'try it' }, { t: 'lab', x: 'no problem' }],
}
for (const [type, [good, bad]] of Object.entries(blockCases)) {
  test(`block ${type}: valid shape passes, invalid shape fails`, () => {
    assert.deepStrictEqual(validateBlocks([good], 'b'), [])
    assert.ok(validateBlocks([bad], 'b').length > 0)
  })
}

// WHY: sources become links readers click, so only https may load
test('fails fast: article source url that is not https', () => {
  const bad = withChange({ sources: [{ title: 't', url: 'javascript:alert(1)' }] })
  assert.throws(() => loadArticles(makeDir({ 'concept/caching.json': bad })), /sources\[0\]\.url/)
})

// WHY: a figure src that leaves the site or runs code must stop the deploy
test('fails fast: article figure with an unsafe src', () => {
  const bad = withChange({ sections: [{ heading: 'H', blocks: [{ t: 'figure', src: '//evil.example/a.svg', alt: 'a' }] }] })
  assert.throws(() => loadArticles(makeDir({ 'concept/caching.json': bad })), /figure/)
})
