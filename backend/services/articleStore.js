// service: loads every article file into memory once, at startup
const { loadContent } = require('./contentStore')
const { validateArticle, validateRelated } = require('../models/Article')

// 230 wpm is a typical adult reading speed for technical prose
const WORDS_PER_MINUTE = 230

// reading time counts only prose, so we walk nested blocks instead of counting JSON syntax
// collect every string inside the readable parts of an article
const collectText = (value, out = []) => {
  if (typeof value === 'string') out.push(value)
  else if (Array.isArray(value)) value.forEach((v) => collectText(v, out))
  else if (value && typeof value === 'object') Object.values(value).forEach((v) => collectText(v, out))
  return out
}

// rounded up with a floor of 1 so even a short article never says 0 minutes
const countMinutes = (article) => {
  const text = collectText([article.scenario, article.sections, article.takeaways]).join(' ')
  const words = text.split(/\s+/).filter(Boolean).length
  return Math.max(1, Math.ceil(words / WORDS_PER_MINUTE))
}

// articles keep their <type>/<slug>.json folders; the generic loader does the reading, validating and indexing
const loadArticles = (dir) =>
  loadContent(dir, {
    label: 'Article',
    layout: 'nested',
    validate: validateArticle,
    check: validateRelated,
    build: (article) => {
      const readingMinutes = countMinutes(article)
      const { slug, type, series, title, dek, updated } = article
      return { meta: { slug, type, series, title, dek, updated, readingMinutes }, body: { article: { ...article, readingMinutes } } }
    },
    // series order is the reading path; slug breaks ties so the order is stable
    compare: (a, b) => a.series.localeCompare(b.series) || a.slug.localeCompare(b.slug),
  })

module.exports = { loadArticles }
