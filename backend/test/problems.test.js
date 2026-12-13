// tests: the problem store (validation, fail fast), the cross-store links and the problem routes
const { test } = require('node:test')
const assert = require('node:assert')
const fs = require('fs')
const os = require('os')
const path = require('path')
const { loadArticles } = require('../services/articleStore')
const { loadProblems } = require('../services/problemStore')
const { checkCrossRefs } = require('../services/crossRefs')
const createApp = require('../app')

// the real content is the fixture, so a bad file committed to git fails the tests too
const contentRoot = path.join(__dirname, '..', '..', 'content')
const realProblems = path.join(contentRoot, 'problems')
const realArticles = path.join(contentRoot, 'articles')
const sample = JSON.parse(fs.readFileSync(path.join(realProblems, 'restaurant-search.json'), 'utf8'))
const article = JSON.parse(fs.readFileSync(path.join(realArticles, 'concept', 'caching.json'), 'utf8'))

// writes { 'x.json': obj } into a temp dir and returns it
const makeDir = (files) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'katta-problems-'))
  for (const [file, obj] of Object.entries(files)) {
    fs.mkdirSync(path.join(dir, path.dirname(file)), { recursive: true })
    fs.writeFileSync(path.join(dir, file), typeof obj === 'string' ? obj : JSON.stringify(obj))
  }
  return dir
}

// one-field tweaks of a known-good problem keep each failure case about a single rule
const withChange = (change) => ({ ...sample, ...change })
const block = { t: 'p', x: 'x' }
const section = (id) => ({ id, title: id, blocks: [block] })
const sections = (...ids) => ids.map(section)

// guards the deploy: if any committed problem is invalid, startup would fail in production
test('every problem in the real content dir is valid and loads', () => {
  const store = loadProblems(realProblems)
  assert.deepStrictEqual(store.list.map((p) => p.slug), ['order-status-updates', 'restaurant-search'])
  assert.match(store.bySlug.get('restaurant-search').etag, /^"[0-9a-f]{40}"$/)
})

// related.articles must be real articles; the real files prove the committed links are not dangling
test('real problems link only to real articles', () => {
  const problems = loadProblems(realProblems)
  const articles = loadArticles(realArticles)
  for (const { data } of problems.list) {
    for (const slug of data.related.articles) assert.ok(articles.bySlug.has(slug), slug)
  }
})

// one case per validation rule, so each rule is proven to stop the deploy
const failures = {
  'unknown format': { 'restaurant-search.json': withChange({ format: 99 }) },
  'missing required section': { 'restaurant-search.json': withChange({ sections: sections('brief', 'requirements') }) },
  'required sections out of order': {
    'restaurant-search.json': withChange({ sections: sections('requirements', 'brief', 'constraints') }),
  },
  'extra section before the required ones': {
    'restaurant-search.json': withChange({ sections: sections('notes', 'brief', 'requirements', 'constraints') }),
  },
  'duplicate section id': {
    'restaurant-search.json': withChange({ sections: sections('brief', 'requirements', 'constraints', 'brief') }),
  },
  'unknown block type': {
    'restaurant-search.json': withChange({
      sections: [{ id: 'brief', title: 'B', blocks: [{ t: 'video' }] }, section('requirements'), section('constraints')],
    }),
  },
  'empty blocks': {
    'restaurant-search.json': withChange({
      sections: [{ id: 'brief', title: 'B', blocks: [] }, section('requirements'), section('constraints')],
    }),
  },
  'bad slug': { 'Bad_Slug.json': withChange({ slug: 'Bad_Slug' }) },
  'slug differs from the file name': { 'restaurant-search.json': withChange({ slug: 'other' }) },
  'bad difficulty': { 'restaurant-search.json': withChange({ difficulty: 'brutal' }) },
  'no topics': { 'restaurant-search.json': withChange({ topics: [] }) },
  'uppercase topic': { 'restaurant-search.json': withChange({ topics: ['Search'] }) },
  'bad updated date': { 'restaurant-search.json': withChange({ updated: '13/12/2026' }) },
  'related is not an object': { 'restaurant-search.json': withChange({ related: [] }) },
  'invalid JSON': { 'restaurant-search.json': '{ nope' },
  'stray non-JSON file': { 'restaurant-search.json': sample, 'notes.txt': 'hi' },
}
// generated from the table above so adding a rule means adding one line
for (const [name, files] of Object.entries(failures)) {
  test(`fails fast: ${name}`, () => {
    assert.throws(() => loadProblems(makeDir(files)), /Problem load failed/)
  })
}

// reviewers need all problems at once, not one per deploy
test('fails fast with every error listed', () => {
  const dir = makeDir({
    'restaurant-search.json': withChange({ title: '', difficulty: 'brutal' }),
    'other.json': withChange({ slug: 'wrong' }),
  })
  assert.throws(() => loadProblems(dir), (err) => {
    assert.match(err.message, /restaurant-search\.json: title/)
    assert.match(err.message, /restaurant-search\.json: difficulty/)
    assert.match(err.message, /other\.json: slug/)
    return true
  })
})

// a wrong PROBLEMS_DIR must not boot an empty-but-healthy site
test('fails when the problems dir is missing', () => {
  assert.throws(() => loadProblems('/no/such/dir'), /content directory not found/)
})

// a future format is one table entry, so a new required list must really change what is demanded
test('a second format would use its own required sections', () => {
  const { FORMATS } = require('../models/Problem')
  FORMATS[2] = { required: ['brief'] }
  try {
    const store = loadProblems(makeDir({ 'restaurant-search.json': withChange({ format: 2, sections: sections('brief') }) }))
    assert.strictEqual(store.list.length, 1)
  } finally {
    delete FORMATS[2]
  }
})

// the links between the two stores can only be checked with both loaded
test('cross-store links', async (t) => {
  const articles = loadArticles(makeDir({ 'concept/caching.json': article }))
  const withLab = (problem) => ({
    ...article,
    sections: [{ heading: 'Lab', blocks: [{ t: 'lab', problem, x: 'Try it' }] }],
  })

  await t.test('related article missing fails', () => {
    const problems = loadProblems(makeDir({ 'restaurant-search.json': withChange({ related: { articles: ['ghost'] } }) }))
    assert.throws(() => checkCrossRefs(articles, problems), /related\.articles slug "ghost"/)
  })

  await t.test('lab block pointing at a missing problem fails', () => {
    const labbed = loadArticles(makeDir({ 'concept/caching.json': withLab('ghost') }))
    const problems = loadProblems(makeDir({ 'restaurant-search.json': withChange({ related: { articles: ['caching'] } }) }))
    assert.throws(() => checkCrossRefs(labbed, problems), /lab problem "ghost"/)
  })

  await t.test('valid links pass', () => {
    const labbed = loadArticles(makeDir({ 'concept/caching.json': withLab('restaurant-search') }))
    const problems = loadProblems(makeDir({ 'restaurant-search.json': withChange({ related: { articles: ['caching'] } }) }))
    checkCrossRefs(labbed, problems)
  })
})

// real port plus global fetch, because the 304 logic depends on the headers fetch actually sends
const serve = async () => {
  const app = createApp({
    store: loadArticles(realArticles),
    problemStore: loadProblems(realProblems),
    verifyToken: async () => ({}),
    sessionSecret: 'test',
    quiet: true,
  })
  const server = await new Promise((resolve) => {
    const s = app.listen(0, () => resolve(s))
  })
  return { server, url: `http://127.0.0.1:${server.address().port}` }
}

test('problem routes', async (t) => {
  const { server, url } = await serve()
  t.after(() => server.close())

  // the list page must get header fields only, without signing in, and with the shared cache headers
  await t.test('list has headers only, with cache headers', async () => {
    const res = await fetch(`${url}/problems`)
    assert.strictEqual(res.status, 200)
    assert.strictEqual(res.headers.get('cache-control'), 'public, max-age=300, stale-while-revalidate=86400')
    const { problems } = await res.json()
    assert.deepStrictEqual(problems.map((p) => p.slug), ['order-status-updates', 'restaurant-search'])
    assert.deepStrictEqual(Object.keys(problems[0]).sort(), ['difficulty', 'slug', 'title', 'topics', 'updated'])
  })

  // the frontend lists one difficulty at a time
  await t.test('?difficulty= filters', async () => {
    const { problems } = await (await fetch(`${url}/problems?difficulty=medium`)).json()
    assert.deepStrictEqual(problems.map((p) => p.slug), ['restaurant-search'])
  })

  // topic is free-form, so a known one filters and an unknown one is an empty list, not an error
  await t.test('?topic= filters', async () => {
    const hit = await (await fetch(`${url}/problems?topic=search`)).json()
    assert.deepStrictEqual(hit.problems.map((p) => p.slug), ['restaurant-search'])
    const miss = await fetch(`${url}/problems?topic=nonsense`)
    assert.strictEqual(miss.status, 200)
    assert.deepStrictEqual((await miss.json()).problems, [])
  })

  // a typo should be an error, not a silently empty list
  await t.test('bad difficulty is 400', async () => {
    const res = await fetch(`${url}/problems?difficulty=nonsense`)
    assert.strictEqual(res.status, 400)
  })

  // the problem page needs the full body with every section
  await t.test('one problem', async () => {
    const res = await fetch(`${url}/problems/order-status-updates`)
    assert.strictEqual(res.status, 200)
    const { problem } = await res.json()
    assert.strictEqual(problem.slug, 'order-status-updates')
    assert.deepStrictEqual(problem.sections.map((s) => s.id), ['brief', 'requirements', 'constraints'])
  })

  // missing problems must be a JSON 404 the frontend can show, not an HTML error page
  await t.test('unknown slug is 404', async () => {
    const res = await fetch(`${url}/problems/ghost`)
    assert.strictEqual(res.status, 404)
    assert.deepStrictEqual(await res.json(), { error: 'Problem not found' })
  })

  // proves the shared If-None-Match handling also serves problems
  await t.test('If-None-Match gives 304', async () => {
    for (const p of ['/problems/order-status-updates', '/problems']) {
      const first = await fetch(url + p)
      const etag = first.headers.get('etag')
      const second = await fetch(url + p, { headers: { 'If-None-Match': etag } })
      assert.strictEqual(second.status, 304)
    }
  })
})

// WHY: lab blocks inside problems open other problems, so a dangling slug there must stop startup like it does in articles
test('cross-refs fail on a lab block in a problem that names a missing problem', () => {
  const lab = withChange({
    sections: [...sample.sections, { id: 'extra', title: 'Extra', blocks: [{ t: 'lab', problem: 'ghost', x: 'try' }] }],
    related: { articles: [] },
  })
  const dir = makeDir({ 'restaurant-search.json': lab })
  assert.throws(() => checkCrossRefs(loadArticles(realArticles), loadProblems(dir)), /lab problem "ghost"/)
})
