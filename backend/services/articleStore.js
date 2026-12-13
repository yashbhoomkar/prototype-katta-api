// service: loads every article file into memory once, at startup
const fs = require('fs')
const path = require('path')
const crypto = require('crypto')
const { validateArticle, validateRelated } = require('../models/Article')

const WORDS_PER_MINUTE = 230

// collect every string inside the readable parts of an article
const collectText = (value, out = []) => {
  if (typeof value === 'string') out.push(value)
  else if (Array.isArray(value)) value.forEach((v) => collectText(v, out))
  else if (value && typeof value === 'object') Object.values(value).forEach((v) => collectText(v, out))
  return out
}

const countMinutes = (article) => {
  const text = collectText([article.scenario, article.sections, article.takeaways]).join(' ')
  const words = text.split(/\s+/).filter(Boolean).length
  return Math.max(1, Math.ceil(words / WORDS_PER_MINUTE))
}

const loadArticles = (dir) => {
  const errors = []
  const loaded = []

  if (!fs.existsSync(dir)) throw new Error(`Article load failed:\n- content directory not found: ${dir}`)

  for (const folder of fs.readdirSync(dir, { withFileTypes: true })) {
    if (!folder.isDirectory() || folder.name.startsWith('.')) continue
    for (const name of fs.readdirSync(path.join(dir, folder.name))) {
      if (name.startsWith('.')) continue
      const file = `${folder.name}/${name}`
      if (!name.endsWith('.json')) {
        errors.push(`${file}: only .json files are allowed`)
        continue
      }
      let obj
      try {
        obj = JSON.parse(fs.readFileSync(path.join(dir, file), 'utf8'))
      } catch (err) {
        errors.push(`${file}: invalid JSON (${err.message})`)
        continue
      }
      const fileErrors = validateArticle(obj, file)
      if (fileErrors.length) errors.push(...fileErrors)
      else loaded.push(obj)
    }
  }

  const seen = new Set()
  for (const a of loaded) {
    if (seen.has(a.slug)) errors.push(`${a.type}/${a.slug}.json: duplicate slug "${a.slug}"`)
    seen.add(a.slug)
  }
  errors.push(...validateRelated(loaded))

  if (errors.length) throw new Error(`Article load failed:\n${errors.map((e) => `- ${e}`).join('\n')}`)

  // precompute the body and ETag once so requests do no work
  const entries = loaded.map((article) => {
    const readingMinutes = countMinutes(article)
    const json = JSON.stringify({ article: { ...article, readingMinutes } })
    const etag = `"${crypto.createHash('sha1').update(json).digest('hex')}"`
    const { slug, type, series, title, dek, updated } = article
    return { slug, type, series, title, dek, updated, readingMinutes, json, etag }
  })
  entries.sort((a, b) => a.series.localeCompare(b.series) || a.slug.localeCompare(b.slug))

  const bySlug = new Map(entries.map((e) => [e.slug, e]))
  return { bySlug, list: entries }
}

module.exports = { loadArticles }
