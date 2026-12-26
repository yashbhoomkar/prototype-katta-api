// tests: content/learn-aws, which no server code loads. syscode's build reads it, so a bad file must fail here, before that build does
const { test } = require('node:test')
const assert = require('node:assert')
const fs = require('fs')
const path = require('path')
const { validateBlocks, isoDate } = require('../models/Article')

// why the real folder: the committed content is what ships
const dir = path.join(__dirname, '..', '..', 'content', 'learn-aws')
const read = (file) => JSON.parse(fs.readFileSync(path.join(dir, file), 'utf8'))

// why: a file the index misses would be lost without a word, and an unknown group or block kind would leave a hole on the page
test('every Learn AWS article is valid, listed, and in a known group', () => {
  const { articles } = read('index.json')
  const groups = read('groups.json').map(([id]) => id)
  // why checked against the folder: the index and the files must name the same articles, each once
  const files = fs.readdirSync(dir).filter((f) => !['index.json', 'groups.json'].includes(f))
  assert.deepStrictEqual(files.sort(), articles.map((slug) => `${slug}.json`).sort())
  // why also against system design: both tracks' pages and saved progress are keyed by slug in one build
  const taken = new Set(require('../../content/articles/index.json').articles.map((name) => name.split('/')[1]))
  for (const slug of articles) {
    const article = read(`${slug}.json`)
    assert.strictEqual(article.slug, slug)
    assert.ok(!taken.has(slug), slug)
    assert.strictEqual(article.section, 'aws')
    assert.ok(groups.includes(article.group), article.group)
    // why the same rules as the other articles: one renderer draws both
    // why the corner is filled in first: a table that compares two things by row has no heading over the row names, and the words are final
    const body = article.body.map((b) => (b.t === 'table' && b.head[0] === '' ? { ...b, head: ['-', ...b.head.slice(1)] } : b))
    assert.deepStrictEqual(validateBlocks(body, 'body'), [])
    assert.ok(isoDate(article.date), article.date)
    for (const key of ['no', 'title', 'dek']) assert.ok(article[key], key)
    // why https only: the page shows each source as a link
    for (const { label, url } of article.sources) assert.ok(label && url.startsWith('https://'), url)
  }
})
