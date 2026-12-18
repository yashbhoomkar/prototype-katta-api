// tests: article store (validation, fail fast) and the article routes
const { test } = require('node:test')
const assert = require('node:assert')
const fs = require('fs')
const os = require('os')
const path = require('path')
const { loadArticles } = require('../services/articleStore')
const { loadProblems } = require('../services/problemStore')
const { loadComponents } = require('../services/componentStore')
const { validateBlocks, isoDate, BLOCK_TYPES } = require('../models/Article')
const { previewParagraphs, sectionNames } = require('../services/articlePreview')
const createApp = require('../app')

// the real content is the fixture, so a bad article committed to git fails the tests too
const realDir = path.join(__dirname, '..', '..', 'content', 'articles')
// the app needs a problem store to be built (the /v1/me routes use it), though these tests never touch problems
const realProblemsDir = path.join(__dirname, '..', '..', 'content', 'problems')
const componentStore = loadComponents(path.join(__dirname, '..', '..', 'content', 'components.json'))
const readReal = (file) => JSON.parse(fs.readFileSync(path.join(realDir, file), 'utf8'))
// a free and a paid article of the real content: small fixtures that are known-good by the test above
const free = readReal('interview-questions/url-shortener.json')
const paid = readReal('concepts/caching.json')
const groups = readReal('groups.json')
const example = readReal('example.json')
const problemLinks = readReal('problem-links.json')

// writes { 'concepts/x.json': obj } into a temp dir with an index (in the order given), the groups and the example, and returns it
// WHY index defaults to the files' own order: most cases are about one rule and should not have to spell out the index
const makeDir = (files, index) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'katta-content-'))
  const all = { 'groups.json': groups, 'example.json': example, 'problem-links.json': problemLinks, 'index.json': { articles: index || Object.keys(files).filter((f) => f.includes('/')).map((f) => f.replace(/\.json$/, '')) }, ...files }
  for (const [file, obj] of Object.entries(all)) {
    fs.mkdirSync(path.join(dir, path.dirname(file)), { recursive: true })
    fs.writeFileSync(path.join(dir, file), typeof obj === 'string' ? obj : JSON.stringify(obj))
  }
  return dir
}

// one-field tweaks of a known-good article keep each failure case about a single rule
const withChange = (change) => ({ ...paid, ...change })

// guards the deploy: if any committed article is invalid, startup would fail in production
test('every article in the real content dir is valid and loads', () => {
  const store = loadArticles(realDir)
  assert.strictEqual(store.list.length, 69)
  const entry = store.bySlug.get('caching')
  assert.ok(entry.readingMinutes >= 1)
  assert.match(entry.etag, /^"[0-9a-f]{40}"$/)
  assert.strictEqual(JSON.parse(entry.json).article.slug, 'caching')
  // the real index names every file once, so the reading path has no gaps
  assert.strictEqual(new Set(store.list.map((a) => `${a.section}/${a.slug}`)).size, 69)
})

// tech.katta.cc's counts: they are what the site shows, so the port must not lose or add an article
test('the real content has the four sections with tech.katta.cc\'s counts and 5 free articles', () => {
  const store = loadArticles(realDir)
  const count = (key, value) => store.list.filter((a) => a[key] === value).length
  assert.deepStrictEqual(['concepts', 'components', 'interview-questions', 'real-systems'].map((s) => count('section', s)), [21, 10, 32, 6])
  assert.strictEqual(count('access', 'free'), 5)
})

// the deploy runs this check at startup, so it is run here on the real files: every lab card maps to a real problem (or to none) and every
// problem's related article exists
test('the real articles and problems agree (cross-reference check)', () => {
  const real = loadArticles(realDir)
  const { checkCrossRefs } = require('../services/crossRefs')
  checkCrossRefs(real, loadProblems(realProblemsDir, real))
  // ind-vs-pak is tech.katta.cc's name for this site's ind-vs-pak-live-score problem
  assert.strictEqual(real.problemLinks['ind-vs-pak'], 'ind-vs-pak-live-score')
})

// the practice data is answers (a reference design per question) and the prototype has its own problems, so it must never be served
test('practice data is not served', () => {
  const store = loadArticles(realDir)
  for (const e of store.list) {
    assert.ok(!('practice' in JSON.parse(e.json).article), e.slug)
    assert.ok(!e.json.includes('"reference"'), e.slug)
  }
})

// the reading path is the index's order, so it must beat file or alphabetical order
test('sorts by the index', () => {
  const dir = makeDir({ 'concepts/caching.json': paid, 'interview-questions/url-shortener.json': free }, ['interview-questions/url-shortener', 'concepts/caching'])
  assert.deepStrictEqual(loadArticles(dir).list.map((a) => a.slug), ['url-shortener', 'caching'])
})

// "9 Nov 2026" is displayed as is, and sorted and tagged "New" by the ISO form
test('isoDate: real days only', () => {
  assert.strictEqual(isoDate('9 Nov 2026'), '2026-11-09')
  assert.strictEqual(isoDate('31 Feb 2026'), null)
  assert.strictEqual(isoDate('2026-11-09'), null)
  assert.strictEqual(isoDate('9 Nov'), null)
})

// one case per validation rule, so each rule is proven to stop the deploy
const failures = {
  'slug breaks the regex': { 'concepts/Bad_Slug.json': withChange({ slug: 'Bad_Slug' }) },
  'slug differs from the file name': { 'concepts/caching.json': withChange({ slug: 'other' }) },
  'section differs from the folder': { 'components/caching.json': paid },
  'unknown section': { 'notes/caching.json': withChange({ section: 'notes' }) },
  'missing title': { 'concepts/caching.json': withChange({ title: undefined }) },
  'bad date': { 'concepts/caching.json': withChange({ date: '2026-11-09' }) },
  'bad access': { 'concepts/caching.json': withChange({ access: 'premium' }) },
  'group not in groups.json': { 'concepts/caching.json': withChange({ group: 'nonsense' }) },
  'empty body': { 'concepts/caching.json': withChange({ body: [] }) },
  'unknown block type': { 'concepts/caching.json': withChange({ body: [{ t: 'video' }] }) },
  'source that is not https': { 'concepts/caching.json': withChange({ sources: [{ label: 'x', url: 'javascript:alert(1)' }] }) },
  'lab card with no entry in problem-links.json': { 'concepts/caching.json': withChange({ body: [{ t: 'lab', to: 'problems/ghost', x: 'try' }] }) },
  'invalid JSON': { 'concepts/caching.json': '{ nope' },
}
// generated from the table above so adding a rule means adding one line
for (const [name, files] of Object.entries(failures)) {
  test(`fails fast: ${name}`, () => {
    assert.throws(() => loadArticles(makeDir(files)), /Article load failed/)
  })
}

// the index is the only way into the lists, so a file it forgets or a name it invents must stop the deploy
test('fails fast: the index and the files disagree', () => {
  assert.throws(() => loadArticles(makeDir({ 'concepts/caching.json': paid }, ['concepts/caching', 'concepts/ghost'])), /index\.json: "concepts\/ghost" has no article file/)
  assert.throws(() => loadArticles(makeDir({ 'concepts/caching.json': paid }, [])), /missing from the reading order/)
  assert.throws(() => loadArticles(makeDir({ 'concepts/caching.json': paid }, ['concepts/caching', 'concepts/caching'])), /listed twice/)
})

// reviewers need all problems at once, not one per deploy
test('fails fast with every error listed', () => {
  const dir = makeDir({
    'concepts/caching.json': withChange({ title: '', body: [] }),
    'concepts/other.json': withChange({ slug: 'wrong' }),
  })
  try {
    loadArticles(dir)
    assert.fail('should have thrown')
  } catch (err) {
    assert.match(err.message, /caching\.json: title/)
    assert.match(err.message, /caching\.json: body/)
    assert.match(err.message, /other\.json: slug/)
  }
})

// a wrong CONTENT_DIR must not boot an empty-but-healthy site
test('fails when the content dir is missing', () => {
  assert.throws(() => loadArticles('/no/such/dir'), /content directory not found|not found/)
})

// WHY: one valid and one invalid shape per block kind, so each schema is proven to accept tech.katta.cc's shape and reject a broken one
const blockCases = {
  h2: [{ t: 'h2', x: 'text' }, { t: 'h2', x: '' }],
  h3: [{ t: 'h3', x: 'text' }, { t: 'h3' }],
  p: [{ t: 'p', x: 'text' }, { t: 'p', text: 'old field name' }],
  analogy: [{ t: 'analogy', x: 'text' }, { t: 'analogy' }],
  list: [{ t: 'list', items: ['a', 'b'] }, { t: 'list', items: [] }],
  fig: [{ t: 'fig', id: 'ca-why', cap: 'c' }, { t: 'fig', id: 'Bad Id', cap: 'c' }],
  example: [{ t: 'example' }, 'not a block'],
  type: [
    { t: 'type', name: 'n', kind: 'k', what: 'w', use: 'u', avoid: 'a', ex: 'e', like: 'l', more: ['m'] },
    { t: 'type', name: 'n', kind: 'k', what: 'w', use: 'u', avoid: 'a' },
  ],
  code: [{ t: 'code', label: 'l', x: 'select 1', say: 's' }, { t: 'code', x: 'no label' }],
  table: [{ t: 'table', head: ['a', 'b'], rows: [['1', '2']] }, { t: 'table', head: ['a', 'b'], rows: [['1']] }],
  lab: [{ t: 'lab', to: 'problems/challenge/read-heavy', x: 'try it', go: 'Go' }, { t: 'lab', to: 'elsewhere', x: 'try it' }],
  more: [{ t: 'more', label: 'l', body: [{ t: 'p', x: 'inner' }] }, { t: 'more', label: 'l', body: [{ t: 'video' }] }],
}
test('every block kind has a case', () => {
  assert.deepStrictEqual(Object.keys(blockCases).sort(), [...BLOCK_TYPES].sort())
})
for (const [type, [good, bad]] of Object.entries(blockCases)) {
  test(`block ${type}: valid shape passes, invalid shape fails`, () => {
    assert.deepStrictEqual(validateBlocks([good], 'b'), [])
    assert.ok(validateBlocks([bad], 'b').length > 0)
  })
}

// real port plus global fetch, because the 304 logic depends on the headers fetch actually sends
// the routes, on a real port with the global fetch; the whole real content is served, as in production
const serve = async (options = {}) => {
  const real = loadArticles(realDir)
  const app = createApp({ store: real, problemStore: loadProblems(realProblemsDir, real), componentStore, verifyToken: async () => ({}), sessionSecret: 'test', quiet: true, ...options })
  const server = await new Promise((resolve) => {
    const s = app.listen(0, () => resolve(s))
  })
  return { server, url: `http://127.0.0.1:${server.address().port}` }
}

test('article routes', async (t) => {
  const { server, url } = await serve()
  t.after(() => server.close())

  // pins the public Cache-Control value, since the CDN depends on it
  await t.test('list has summaries only, with cache headers and the groups', async () => {
    const res = await fetch(`${url}/v1/articles`)
    assert.strictEqual(res.status, 200)
    assert.strictEqual(res.headers.get('cache-control'), 'public, max-age=300, stale-while-revalidate=86400')
    const { articles, groups: g } = await res.json()
    assert.strictEqual(articles.length, 69)
    // the index's order: networking-essentials opens the reading path, as on tech.katta.cc
    assert.strictEqual(articles[0].slug, 'networking-essentials')
    assert.deepStrictEqual(
      Object.keys(articles[0]).sort(),
      ['access', 'date', 'dek', 'fig', 'group', 'no', 'readingMinutes', 'section', 'slug', 'tag', 'title', 'updated']
    )
    assert.ok(!('body' in articles[0]))
    assert.deepStrictEqual(Object.keys(g).sort(), ['components', 'concepts', 'interview-questions', 'real-systems'])
  })

  // the frontend lists one section per page
  await t.test('?section= filters', async () => {
    const { articles } = await (await fetch(`${url}/v1/articles?section=real-systems`)).json()
    assert.deepStrictEqual(articles.map((a) => a.slug), ['shopify-reservations', 'discord-messages', 'slack-job-queue', 'figma-multiplayer', 'spotify-data-lake', 'meta-zgateway'])
  })

  // a typo should be an error, not a silently empty list
  await t.test('bad section is 400', async () => {
    const res = await fetch(`${url}/v1/articles?section=nonsense`)
    assert.strictEqual(res.status, 400)
  })

  // the detail page needs the full body, the example system and an ETag to revalidate
  await t.test('one article', async () => {
    const res = await fetch(`${url}/v1/articles/caching`)
    assert.strictEqual(res.status, 200)
    assert.ok(res.headers.get('etag'))
    const { article } = await res.json()
    assert.strictEqual(article.slug, 'caching')
    assert.strictEqual(article.section, 'concepts')
    assert.ok(article.body.some((b) => b.t === 'fig'))
    assert.strictEqual(article.example.name, 'Zotato')
    assert.ok(article.readingMinutes >= 1 && /^\d{4}-\d{2}-\d{2}$/.test(article.updated))
    assert.ok(!article.locked)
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
    assert.deepStrictEqual(await res.json(), { status: 'ok', articles: 69 })
  })
})

// WHY: tech.katta.cc's rule when sign-in is required: free articles are whole for everyone, a paid one is a preview until the reader signs in;
// the list stays public so the sidebar and search work before sign-in
test('gated routes: free whole, paid preview, list public', async (t) => {
  const { server, url } = await serve({ signinRequired: true })
  t.after(() => server.close())
  const list = await fetch(`${url}/v1/articles`)
  assert.strictEqual(list.status, 200)
  assert.match(list.headers.get('cache-control'), /^private/)
  const whole = await (await fetch(`${url}/v1/articles/url-shortener`)).json()
  assert.ok(!whole.article.locked && whole.article.body.length > 10)
  const res = await fetch(`${url}/v1/articles/caching`)
  assert.strictEqual(res.status, 200)
  const { article } = await res.json()
  assert.strictEqual(article.locked, true)
  // the header, at most two paragraphs and the headings, nothing else
  assert.ok(article.body.length <= 2 && article.body.every((b) => b.t === 'p'))
  assert.ok(article.headings.length > 0)
  assert.strictEqual(article.title, 'Caching: when to add a cache, and how to explain it')
  assert.ok(!JSON.stringify(article).includes('"t":"fig"'))
})

// WHY: the preview rule is pure so it is proven without a server: two paragraphs, 150 words, cut at a sentence, headings listed
test('preview: two paragraphs, cut at a sentence, headings only', () => {
  const long = Array.from({ length: 40 }, (_, i) => `Sentence number ${i} says something.`).join(' ')
  const body = [{ t: 'h2', x: 'One' }, { t: 'fig', id: 'a-b', cap: 'c' }, { t: 'p', x: long }, { t: 'p', x: 'Second.' }, { t: 'p', x: 'Third.' }]
  const out = previewParagraphs(body)
  // the first paragraph alone spends the 150 words, so the second is left out
  assert.strictEqual(out.length, 1)
  assert.ok(out[0].x.split(/\s+/).length <= 150 && out[0].x.endsWith('.'))
  assert.strictEqual(previewParagraphs([{ t: 'p', x: 'One.' }, { t: 'p', x: 'Two.' }, { t: 'p', x: 'Three.' }]).length, 2)
  assert.deepStrictEqual(sectionNames(body), ['One'])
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
  const dir = makeDir({ 'concepts/caching.json': paid })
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

