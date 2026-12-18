// service: loads every article file into memory once, at startup
const fs = require('fs')
const path = require('path')
const { loadContent, etagOf } = require('./contentStore')
const { validateArticle, validateSet, isoDate } = require('../models/Article')
const { previewParagraphs, sectionNames } = require('./articlePreview')

// tech.katta.cc's rule, as is: the words of the body's JSON at 230 a minute, never under 3. WHY not a cleverer count: the same article must
// say the same "N min read" on both sites, and the JSON's own punctuation is a small, steady overcount that the live site already shows
const WORDS_PER_MINUTE = 230
const MIN_MINUTES = 3
const countMinutes = (article) => Math.max(MIN_MINUTES, Math.round(JSON.stringify(article.body || []).split(/\s+/).length / WORDS_PER_MINUTE))

// reads one of the two files that sit beside the article folders; a missing or broken one stops the deploy with its name
const readJson = (dir, name) => {
  const file = path.join(dir, name)
  if (!fs.existsSync(file)) throw new Error(`Article load failed:\n- ${name} not found in ${dir}`)
  try {
    return JSON.parse(fs.readFileSync(file, 'utf8'))
  } catch (err) {
    throw new Error(`Article load failed:\n- ${name}: invalid JSON (${err.message})`)
  }
}

// articles keep their <section>/<slug>.json folders; the generic loader does the reading, validating and indexing
// index.json is the reading order, groups.json names the groups, example.json is the made-up system the articles explain ideas with and
// problem-links.json maps the problems and challenges the articles name onto this site's problems
const loadArticles = (dir) => {
  const { articles: index } = readJson(dir, 'index.json')
  const groups = readJson(dir, 'groups.json')
  const example = readJson(dir, 'example.json')
  // tech.katta.cc problem / challenge name -> this site's problem slug (or null: no equivalent here), so a "try it" card can resolve
  const problemLinks = readJson(dir, 'problem-links.json')
  const position = new Map((Array.isArray(index) ? index : []).map((e, i) => [e, i]))

  const store = loadContent(dir, {
    label: 'Article',
    layout: 'nested',
    validate: validateArticle,
    check: (articles) => validateSet(articles, index, groups, problemLinks),
    build: (article) => {
      // WHY the practice data is left out: the prototype has its own problems (content/problems), and tech.katta.cc's practice object
      // (the reference design and the wrong designs, over 500 KB in all) is answers a reader must not receive
      const { practice, ...rest } = article
      const readingMinutes = countMinutes(article)
      const updated = isoDate(article.date)
      const head = { section: article.section, slug: article.slug, group: article.group, no: article.no, tag: article.tag, access: article.access, date: article.date, updated, title: article.title, dek: article.dek, readingMinutes }
      // the first figure's id, so a list card can draw it small
      const fig = article.body.find((b) => b.t === 'fig')
      const full = { article: { ...rest, updated, readingMinutes, example } }
      // WHY a second, precomputed body: a signed-out reader of a paid article gets this one, and building it per request would repeat work
      const previewJson = JSON.stringify({ article: { ...head, example, body: previewParagraphs(article.body), headings: sectionNames(article.body), locked: true } })
      return { meta: { ...head, ...(fig && { fig: fig.id }), previewJson, previewEtag: etagOf(previewJson) }, body: full }
    },
    // the reading path is the index's order; slug breaks ties so the order is stable even for a file the index check already rejects
    compare: (a, b) => (position.get(`${a.section}/${a.slug}`) ?? 1e9) - (position.get(`${b.section}/${b.slug}`) ?? 1e9) || a.slug.localeCompare(b.slug),
  })
  return { ...store, problemLinks }
}

module.exports = { loadArticles, countMinutes }
