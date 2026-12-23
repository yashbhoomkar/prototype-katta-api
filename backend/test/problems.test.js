// tests: the problem store (validation, fail fast), the cross-store links and the problem routes
const { test } = require('node:test')
const assert = require('node:assert')
const fs = require('fs')
const os = require('os')
const path = require('path')
const { loadArticles } = require('../services/articleStore')
const { loadProblems } = require('../services/problemStore')
const { loadComponents } = require('../services/componentStore')
const { checkCrossRefs } = require('../services/crossRefs')
const createApp = require('../app')

// the real content is the fixture, so a bad file committed to git fails the tests too
const contentRoot = path.join(__dirname, '..', '..', 'content')
const realProblems = path.join(contentRoot, 'problems')
const realArticles = path.join(contentRoot, 'articles')
// the problems need the article store to build their links, so every load in this file goes through one real store
const realArticleStore = loadArticles(realArticles)
const load = (dir) => loadProblems(dir, realArticleStore)
// related is reset because the committed file links to its sibling problem, which the one-file temp dirs below don't have; each test then
// states the links it cares about, so a failure is about the rule under test and not a leftover dangling link
const sample = { ...JSON.parse(fs.readFileSync(path.join(realProblems, 'restaurant-search.json'), 'utf8')), related: { articles: ['caching'] } }
const article = JSON.parse(fs.readFileSync(path.join(realArticles, 'concepts', 'caching.json'), 'utf8'))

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
// a problem with its own slug and number, so a test can lay out a numbered set in a few lines
const numbered = (slug, number, related = { articles: ['caching'] }) => withChange({ slug, number, title: `Title ${slug}`, related })
const block = { t: 'p', x: 'x' }
const section = (id) => ({ id, title: id, blocks: [block] })
const sections = (...ids) => ids.map(section)

// guards the deploy: if any committed problem is invalid, startup would fail in production
test('every problem in the real content dir is valid and loads', () => {
  const store = load(realProblems)
  assert.ok(store.list.length > 0)
  assert.match(store.list[0].etag, /^"[0-9a-f]{40}"$/)
})

// related.articles must be real articles; the real files prove the committed links are not dangling
test('real problems link only to real articles', () => {
  const problems = load(realProblems)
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
  'missing number': { 'restaurant-search.json': withChange({ number: undefined }) },
  'number is not an integer': { 'restaurant-search.json': withChange({ number: 1.5 }) },
  'number is a string': { 'restaurant-search.json': withChange({ number: '2' }) },
  'number is zero': { 'restaurant-search.json': withChange({ number: 0 }) },
  'number is negative': { 'restaurant-search.json': withChange({ number: -3 }) },
  'bad slug': { 'Bad_Slug.json': withChange({ slug: 'Bad_Slug' }) },
  'slug differs from the file name': { 'restaurant-search.json': withChange({ slug: 'other' }) },
  'bad difficulty': { 'restaurant-search.json': withChange({ difficulty: 'brutal' }) },
  'no topics': { 'restaurant-search.json': withChange({ topics: [] }) },
  'uppercase topic': { 'restaurant-search.json': withChange({ topics: ['Search'] }) },
  'bad updated date': { 'restaurant-search.json': withChange({ updated: '13/12/2026' }) },
  'related is not an object': { 'restaurant-search.json': withChange({ related: [] }) },
  'related.problems is not an array': { 'restaurant-search.json': withChange({ related: { articles: [], problems: 'other' } }) },
  'related.problems holds a non-slug': { 'restaurant-search.json': withChange({ related: { articles: [], problems: ['Not A Slug'] } }) },
  'related.problems holds a number': { 'restaurant-search.json': withChange({ related: { articles: [], problems: [2] } }) },
  'related.problems lists the problem itself': { 'restaurant-search.json': withChange({ related: { articles: [], problems: ['restaurant-search'] } }) },
  'related.problems repeats a slug': {
    'restaurant-search.json': withChange({ related: { articles: [], problems: ['other', 'other'] } }),
    'other.json': numbered('other', 3),
  },
  'related.problems names a missing problem': { 'restaurant-search.json': withChange({ related: { articles: [], problems: ['ghost'] } }) },
  '_why is not text': { 'restaurant-search.json': withChange({ _why: 5 }) },
  '_why is an empty list': { 'restaurant-search.json': withChange({ _why: [] }) },
  'invalid JSON': { 'restaurant-search.json': '{ nope' },
  'stray non-JSON file': { 'restaurant-search.json': sample, 'notes.txt': 'hi' },
}
// generated from the table above so adding a rule means adding one line
for (const [name, files] of Object.entries(failures)) {
  test(`fails fast: ${name}`, () => {
    assert.throws(() => load(makeDir(files)), /Problem load failed/)
  })
}

// Intent: two problems with one number would make the order ambiguous, so it must stop the deploy, naming both files
test('fails fast on a duplicate number, naming both files', () => {
  const dir = makeDir({
    'alpha.json': withChange({ slug: 'alpha', number: 7 }),
    'beta.json': withChange({ slug: 'beta', number: 7 }),
    'gamma.json': withChange({ slug: 'gamma', number: 8 }),
  })
  assert.throws(() => load(dir), (err) => {
    assert.match(err.message, /beta\.json: duplicate number 7 \(also used by alpha\.json\)/)
    assert.doesNotMatch(err.message, /gamma/)
    return true
  })
})

// Intent: the list order is the owner's numbering, not difficulty or alphabet, so a hard problem can come first
test('the list is sorted by number, not by difficulty or slug', () => {
  const dir = makeDir({
    'b-easy.json': withChange({ slug: 'b-easy', number: 3, difficulty: 'easy' }),
    'a-medium.json': withChange({ slug: 'a-medium', number: 2, difficulty: 'medium' }),
    'z-hard.json': withChange({ slug: 'z-hard', number: 1, difficulty: 'hard' }),
  })
  assert.deepStrictEqual(load(dir).list.map((p) => p.slug), ['z-hard', 'a-medium', 'b-easy'])
})

// Intent: the numbering and order are the owner's to change as problems are added, so this pins the rules (unique, sorted) and not the
// current content, which would fail on every new problem
test('the real problems have unique numbers and the list is sorted by number', () => {
  const { list } = load(realProblems)
  const numbers = list.map((p) => p.number)
  assert.strictEqual(new Set(numbers).size, numbers.length)
  assert.deepStrictEqual(numbers, [...numbers].sort((a, b) => a - b))
})

// Intent: every related problem error is listed in one failure, so one deploy attempt shows all of them; the messages name the file
test('related.problems errors are listed together', () => {
  const dir = makeDir({
    'unknown.json': numbered('unknown', 1, { articles: [], problems: ['ghost'] }),
    'self.json': numbered('self', 2, { articles: [], problems: ['self'] }),
    'dupe.json': numbered('dupe', 3, { articles: [], problems: ['unknown', 'unknown'] }),
    'shape.json': numbered('shape', 4, { articles: [], problems: ['Not A Slug'] }),
  })
  assert.throws(() => load(dir), (err) => {
    assert.match(err.message, /^Problem load failed/)
    assert.match(err.message, /unknown\.json: related\.problems slug "ghost" does not exist/)
    assert.match(err.message, /self\.json: related\.problems must not list the problem itself/)
    assert.match(err.message, /dupe\.json: related\.problems must not repeat a slug/)
    assert.match(err.message, /shape\.json: related\.problems must be an array of lowercase slugs/)
    // each dangling slug is named once: the cross-store check does not repeat it
    assert.strictEqual(err.message.split('"ghost"').length, 2)
    return true
  })
})

// Intent: a store built without the articles would drop every article link, so the wiring mistake must fail loudly at startup
test('loadProblems requires the article store', () => {
  assert.throws(() => loadProblems(realProblems), /needs the loaded article store/)
})

// Intent: the top bar's arrows follow number order, with null at both ends, whatever order the files sit in
test('nav is the neighbour in number order, null at the ends', () => {
  const dir = makeDir({ 'c.json': numbered('c', 30), 'a.json': numbered('a', 10), 'b.json': numbered('b', 20) })
  const nav = (slug) => JSON.parse(load(dir).bySlug.get(slug).json).nav
  const card = (slug, number) => ({ slug, number, title: `Title ${slug}`, difficulty: 'medium' })
  assert.deepStrictEqual(nav('a'), { prev: null, next: card('b', 20) })
  assert.deepStrictEqual(nav('b'), { prev: card('a', 10), next: card('c', 30) })
  assert.deepStrictEqual(nav('c'), { prev: card('b', 20), next: null })
})

// Intent: a lone problem has no neighbours, so both arrows are null instead of pointing at itself
test('nav of a single problem is empty on both sides', () => {
  const body = JSON.parse(load(makeDir({ 'only.json': numbered('only', 1) })).bySlug.get('only').json)
  assert.deepStrictEqual(body.nav, { prev: null, next: null })
})

// Intent: links keep the order the file lists them in (the author's reading order) and carry the fields the links need
test('links resolve articles and problems in file order', () => {
  const dir = makeDir({
    'a.json': numbered('a', 1, { articles: ['caching'], problems: ['c', 'b'] }),
    'b.json': numbered('b', 2),
    'c.json': numbered('c', 3),
  })
  const { links } = JSON.parse(load(dir).bySlug.get('a').json)
  const caching = realArticleStore.bySlug.get('caching')
  assert.deepStrictEqual(links.articles, [{ slug: 'caching', section: caching.section, title: caching.title }])
  assert.deepStrictEqual(links.problems.map((p) => p.slug), ['c', 'b'])
  assert.deepStrictEqual(links.problems[0], { slug: 'c', number: 3, title: 'Title c', difficulty: 'medium' })
})

// Intent: related.problems is optional, so a problem without it has an empty list, not a missing key the page must guard
test('links.problems is an empty list when the file has no related.problems', () => {
  const { links } = JSON.parse(load(makeDir({ 'only.json': numbered('only', 1) })).bySlug.get('only').json)
  assert.deepStrictEqual(links.problems, [])
})

// reviewers need all problems at once, not one per deploy
test('fails fast with every error listed', () => {
  const dir = makeDir({
    'restaurant-search.json': withChange({ title: '', difficulty: 'brutal' }),
    'other.json': withChange({ slug: 'wrong' }),
  })
  assert.throws(() => load(dir), (err) => {
    assert.match(err.message, /restaurant-search\.json: title/)
    assert.match(err.message, /restaurant-search\.json: difficulty/)
    assert.match(err.message, /other\.json: slug/)
    return true
  })
})

// a wrong PROBLEMS_DIR must not boot an empty-but-healthy site
test('fails when the problems dir is missing', () => {
  assert.throws(() => load('/no/such/dir'), /content directory not found/)
})

// a future format is one table entry, so a new required list must really change what is demanded
test('a second format would use its own required sections', () => {
  const { FORMATS } = require('../models/Problem')
  FORMATS[2] = { required: ['brief'] }
  try {
    const store = load(makeDir({ 'restaurant-search.json': withChange({ format: 2, sections: sections('brief') }) }))
    assert.strictEqual(store.list.length, 1)
  } finally {
    delete FORMATS[2]
  }
})

// the links between the two stores can only be checked with both loaded
test('cross-store links', async (t) => {
  // a one-article store built from the real files, with the real index files so the loader's own checks pass
  const miniArticles = (art, links = {}) => {
    const dir = makeDir({
      'concepts/caching.json': art,
      'index.json': { articles: ['concepts/caching'] },
      'groups.json': JSON.parse(fs.readFileSync(path.join(realArticles, 'groups.json'), 'utf8')),
      'example.json': JSON.parse(fs.readFileSync(path.join(realArticles, 'example.json'), 'utf8')),
      'problem-links.json': links,
    })
    return loadArticles(dir)
  }
  const articles = miniArticles(article)
  const withLab = (to) => ({ ...article, body: [{ t: 'lab', to, x: 'Try it' }] })

  await t.test('related article missing fails', () => {
    const problems = load(makeDir({ 'restaurant-search.json': withChange({ related: { articles: ['ghost'] } }) }))
    assert.throws(() => checkCrossRefs(articles, problems), /related\.articles slug "ghost"/)
  })

  await t.test('a problem-links entry pointing at a missing problem fails', () => {
    const labbed = miniArticles(withLab('problems/ghost'), { ghost: 'ghost' })
    const problems = load(makeDir({ 'restaurant-search.json': withChange({ related: { articles: ['caching'] } }) }))
    assert.throws(() => checkCrossRefs(labbed, problems), /"ghost" maps to "ghost", which is not a problem/)
  })

  await t.test('valid links pass, and null means no equivalent here', () => {
    const labbed = miniArticles(withLab('problems/restaurant-search'), { 'restaurant-search': 'restaurant-search', 'challenge/x': null })
    const problems = load(makeDir({ 'restaurant-search.json': withChange({ related: { articles: ['caching'] } }) }))
    checkCrossRefs(labbed, problems)
  })
})

// real port plus global fetch, because the 304 logic depends on the headers fetch actually sends
const serve = async () => {
  const app = createApp({
    store: loadArticles(realArticles),
    problemStore: load(realProblems),
    componentStore: loadComponents(path.join(__dirname, '..', '..', 'content', 'components.json')),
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
    const res = await fetch(`${url}/v1/problems`)
    assert.strictEqual(res.status, 200)
    assert.strictEqual(res.headers.get('cache-control'), 'public, max-age=300, stale-while-revalidate=86400')
    const { problems } = await res.json()
    // the first twelve keep their places; every later problem file is listed too, in the order of its number (new problems come in batches, so they are not named here)
    assert.deepStrictEqual(problems.slice(0, 12).map((p) => p.slug), ['order-status-updates', 'restaurant-search', 'url-shortener', 'paste-bin', 'rate-limiter', 'news-feed', 'notification-sender', 'image-serving', 'leaderboard', 'ticket-booking', 'chat-message-store', 'ind-vs-pak-live-score'])
    assert.strictEqual(problems.length, fs.readdirSync(realProblems).filter((f) => f.endsWith('.json')).length)
    assert.deepStrictEqual(problems.map((p) => p.number), problems.map((p) => p.number).sort((a, b) => a - b))
    assert.deepStrictEqual(Object.keys(problems[0]).sort(), ['acceptance', 'difficulty', 'number', 'slug', 'submissions', 'title', 'topics', 'updated'])
  })

  // the frontend lists one difficulty at a time
  await t.test('?difficulty= filters', async () => {
    const { problems } = await (await fetch(`${url}/v1/problems?difficulty=medium`)).json()
    assert.deepStrictEqual(problems.slice(0, 5).map((p) => p.slug), ['restaurant-search', 'news-feed', 'notification-sender', 'image-serving', 'leaderboard'])
    assert.ok(problems.every((p) => p.difficulty === 'medium'))
  })

  // topic is free-form, so a known one filters and an unknown one is an empty list, not an error
  await t.test('?topic= filters', async () => {
    const hit = await (await fetch(`${url}/v1/problems?topic=search`)).json()
    assert.deepStrictEqual(hit.problems.map((p) => p.slug), ['restaurant-search'])
    const miss = await fetch(`${url}/v1/problems?topic=nonsense`)
    assert.strictEqual(miss.status, 200)
    assert.deepStrictEqual((await miss.json()).problems, [])
  })

  // a typo should be an error, not a silently empty list
  await t.test('bad difficulty is 400', async () => {
    const res = await fetch(`${url}/v1/problems?difficulty=nonsense`)
    assert.strictEqual(res.status, 400)
  })

  // the problem page needs the full body with every section
  await t.test('one problem', async () => {
    const res = await fetch(`${url}/v1/problems/order-status-updates`)
    assert.strictEqual(res.status, 200)
    const { problem } = await res.json()
    assert.strictEqual(problem.slug, 'order-status-updates')
    // the detail is the file as-is, so the number is there for the page title
    assert.strictEqual(problem.number, 1)
    // the page's sections in order: the endpoints and hints are there because the problem has its LLD screen (JUDGE.md 8.8.12)
    assert.deepStrictEqual(problem.sections.map((s) => s.id), ['brief', 'requirements', 'constraints', 'endpoints', 'hints'])
  })

  // the url-shortener file carries a `_why` note for its editors; readers must be served the problem without it, or the page would show an author's working
  await t.test('the author note _why is in the file but not in what is served', async () => {
    const { problem } = await (await fetch(`${url}/v1/problems/url-shortener`)).json()
    assert.strictEqual(problem.slug, 'url-shortener')
    assert.ok(!('_why' in problem))
    assert.ok(JSON.parse(fs.readFileSync(path.join(realProblems, 'url-shortener.json'), 'utf8'))._why.length > 0)
  })

  // the left panel and top bar come from this one call; checked against the list so it holds whatever problems the content has
  await t.test('every problem carries nav that matches the list and links that resolve', async () => {
    const { problems } = await (await fetch(`${url}/v1/problems`)).json()
    const card = (p) => p && { slug: p.slug, number: p.number, title: p.title, difficulty: p.difficulty }
    for (const [i, p] of problems.entries()) {
      const { nav, links } = await (await fetch(`${url}/v1/problems/${p.slug}`)).json()
      assert.deepStrictEqual(nav, { prev: card(problems[i - 1]) || null, next: card(problems[i + 1]) || null })
      for (const l of links.problems) assert.deepStrictEqual(l, card(problems.find((q) => q.slug === l.slug)))
      assert.deepStrictEqual(Object.keys(links), ['articles', 'problems'])
    }
  })

  // missing problems must be a JSON 404 the frontend can show, not an HTML error page
  await t.test('unknown slug is 404', async () => {
    const res = await fetch(`${url}/v1/problems/ghost`)
    assert.strictEqual(res.status, 404)
    assert.deepStrictEqual(await res.json(), { error: 'Problem not found' })
  })

  // proves the shared If-None-Match handling also serves problems
  await t.test('If-None-Match gives 304', async () => {
    for (const p of ['/v1/problems/order-status-updates', '/v1/problems']) {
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
  assert.throws(() => checkCrossRefs(loadArticles(realArticles), load(dir)), /lab problem "ghost"/)
})
