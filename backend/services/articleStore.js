// service: loads every article file into memory once, at startup
const fs = require('fs')
const path = require('path')
const crypto = require('crypto')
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

// everything is validated before anything is served, so a bad article stops the deploy rather than reaching readers
const loadArticles = (dir) => {
  const errors = []
  const loaded = []

  // a wrong CONTENT_DIR would otherwise boot an empty site that looks healthy
  if (!fs.existsSync(dir)) throw new Error(`Article load failed:\n- content directory not found: ${dir}`)

  for (const folder of fs.readdirSync(dir, { withFileTypes: true })) {
    // skip stray files and dotfolders (.git, .DS_Store) that aren't content
    if (!folder.isDirectory() || folder.name.startsWith('.')) continue
    for (const name of fs.readdirSync(path.join(dir, folder.name))) {
      if (name.startsWith('.')) continue
      const file = `${folder.name}/${name}`
      // anything else in a content folder is likely a mistake, so it fails fast instead of being silently ignored
      if (!name.endsWith('.json')) {
        errors.push(`${file}: only .json files are allowed`)
        continue
      }
      // a syntax error is reported with its file instead of crashing on the first one
      let obj
      try {
        obj = JSON.parse(fs.readFileSync(path.join(dir, file), 'utf8'))
      } catch (err) {
        errors.push(`${file}: invalid JSON (${err.message})`)
        continue
      }
      const fileErrors = validateArticle(obj, file)
      // only articles that passed validation are kept
      if (fileErrors.length) errors.push(...fileErrors)
      else loaded.push(obj)
    }
  }

  // duplicate slugs would make one article unreachable behind another
  const seen = new Set()
  for (const a of loaded) {
    if (seen.has(a.slug)) errors.push(`${a.type}/${a.slug}.json: duplicate slug "${a.slug}"`)
    seen.add(a.slug)
  }
  errors.push(...validateRelated(loaded))

  // throw once with every problem listed so one deploy attempt shows all fixes
  if (errors.length) throw new Error(`Article load failed:\n${errors.map((e) => `- ${e}`).join('\n')}`)

  // precompute the body and ETag once so requests do no work
  const entries = loaded.map((article) => {
    const readingMinutes = countMinutes(article)
    const json = JSON.stringify({ article: { ...article, readingMinutes } })
    const etag = `"${crypto.createHash('sha1').update(json).digest('hex')}"`
    const { slug, type, series, title, dek, updated } = article
    return { slug, type, series, title, dek, updated, readingMinutes, json, etag }
  })
  // series order is the reading path; slug breaks ties so the order is stable
  entries.sort((a, b) => a.series.localeCompare(b.series) || a.slug.localeCompare(b.slug))

  // Map for O(1) lookups by slug, list for ordered listing
  const bySlug = new Map(entries.map((e) => [e.slug, e]))
  return { bySlug, list: entries }
}

module.exports = { loadArticles }
