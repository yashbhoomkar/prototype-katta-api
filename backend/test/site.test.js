// tests: the site config (validation, fail fast, counts) and its route
const { test, after } = require('node:test')
const assert = require('node:assert')
const fs = require('fs')
const os = require('os')
const path = require('path')
const { loadArticles } = require('../services/articleStore')
const { loadProblems } = require('../services/problemStore')
const { loadSite } = require('../services/siteStore')
const { loadComponents } = require('../services/componentStore')
const createApp = require('../app')

// the real content is the fixture, so a bad committed site.json fails the tests too
const contentRoot = path.join(__dirname, '..', '..', 'content')
const siteFile = path.join(contentRoot, 'site.json')
const articles = loadArticles(path.join(contentRoot, 'articles'))
const problems = loadProblems(path.join(contentRoot, 'problems'), articles)
const good = JSON.parse(fs.readFileSync(siteFile, 'utf8'))

// writes a site file into a temp dir and returns its path
const makeFile = (content) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'katta-site-'))
  const file = path.join(dir, 'site.json')
  fs.writeFileSync(file, typeof content === 'string' ? content : JSON.stringify(content))
  return file
}

const servers = []
after(() => servers.forEach((s) => s.close()))
// a free port per test so tests don't affect each other
const serve = async () => {
  const app = createApp({ store: articles, problemStore: problems, componentStore: loadComponents(path.join(contentRoot, 'components.json')), siteStore: loadSite(siteFile, articles, problems), verifyToken: async () => ({}), sessionSecret: 'test', quiet: true })
  const server = await new Promise((resolve) => {
    const s = app.listen(0, () => resolve(s))
  })
  servers.push(server)
  return `http://127.0.0.1:${server.address().port}`
}

// the frontend's first call: the config fields must be there with counts beside them
test('GET /site returns the config with counts and public cache headers', async () => {
  const url = await serve()
  const res = await fetch(`${url}/v1/site`)
  assert.strictEqual(res.status, 200)
  assert.match(res.headers.get('cache-control'), /^public, max-age=300/)
  const body = await res.json()
  assert.strictEqual(body.name, 'Tech Katta')
  assert.strictEqual(body.example.name, 'Uber Eats')
  assert.deepStrictEqual(body.nav.map((n) => n.label), ['Articles', 'Problems'])
  assert.deepStrictEqual(Object.keys(body.counts.articles.bySection).sort(), ['components', 'concepts', 'interview-questions', 'real-systems'])
  assert.deepStrictEqual(Object.keys(body.counts.problems.byDifficulty).sort(), ['easy', 'hard', 'medium'])
})

// counts must come from the stores, or the home page would show numbers that disagree with the lists
test('counts match the stores', async () => {
  const body = await (await fetch(`${await serve()}/v1/site`)).json()
  const sum = (o) => Object.values(o).reduce((a, b) => a + b, 0)
  assert.strictEqual(body.counts.articles.total, articles.list.length)
  assert.strictEqual(sum(body.counts.articles.bySection), articles.list.length)
  assert.strictEqual(body.counts.problems.total, problems.list.length)
  assert.strictEqual(sum(body.counts.problems.byDifficulty), problems.list.length)
  assert.strictEqual(body.counts.articles.bySection.concepts, articles.list.filter((a) => a.data.section === 'concepts').length)
})

// 304 on a matching ETag saves the frontend re-downloading config it already has
test('GET /site answers 304 when the ETag matches', async () => {
  const url = await serve()
  const first = await fetch(`${url}/v1/site`)
  const etag = first.headers.get('etag')
  assert.match(etag, /^"[0-9a-f]{40}"$/)
  const second = await fetch(`${url}/v1/site`, { headers: { 'If-None-Match': etag } })
  assert.strictEqual(second.status, 304)
})

// bad config must stop startup, never reach readers
test('an invalid site.json fails fast with every problem listed', () => {
  assert.throws(() => loadSite(makeFile({ ...good, name: '', nav: [] , updated: 'soon' }), articles, problems), (err) => {
    assert.match(err.message, /Site load failed/)
    assert.match(err.message, /name must be/)
    assert.match(err.message, /nav must be/)
    assert.match(err.message, /updated must be/)
    return true
  })
  assert.throws(() => loadSite(makeFile('{ nope'), articles, problems), /invalid JSON/)
  assert.throws(() => loadSite(path.join(os.tmpdir(), 'katta-missing', 'site.json'), articles, problems), /not found/)
  assert.throws(() => loadSite(makeFile({ ...good, nav: [{ label: 'x', href: 'http://evil.example' }] }), articles, problems), /nav\[0\]/)
  assert.throws(() => loadSite(makeFile({ ...good, example: { name: 'Uber Eats' } }), articles, problems), /example/)
})

// WHY: nav hrefs become links on every page, so protocol-relative and script schemes must stop the deploy
for (const href of ['//evil.example', 'javascript:alert(1)', 'http://plain.example']) {
  test(`fails fast: nav href ${href}`, () => {
    const bad = { ...good, nav: [{ label: 'X', href }] }
    assert.throws(() => loadSite(makeFile(bad), articles, problems), /nav\[0\]/)
  })
}

// WHY: an https link is a legitimate nav target (for example a docs site) and must keep working
test('nav accepts a path and an https link', () => {
  const ok = { ...good, nav: [{ label: 'A', href: '/articles' }, { label: 'B', href: 'https://example.com/x' }] }
  assert.doesNotThrow(() => loadSite(makeFile(ok), articles, problems))
})
