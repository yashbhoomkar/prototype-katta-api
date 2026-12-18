// service: loads the site config once at startup and joins it with content counts
const fs = require('fs')
const { validateSite } = require('../models/Site')
const { SECTIONS } = require('../models/Article')
const { DIFFICULTIES } = require('../models/Problem')
const { etagOf } = require('./contentStore')

// counts are computed here, once, because both stores are immutable after startup
// starting every bucket at 0 keeps the shape stable even when a section or difficulty has no content yet
const countContent = (articles, problems) => {
  const bySection = Object.fromEntries(SECTIONS.map((t) => [t, 0]))
  for (const a of articles.list) bySection[a.data.section] += 1
  const byDifficulty = Object.fromEntries(DIFFICULTIES.map((d) => [d, 0]))
  for (const p of problems.list) byDifficulty[p.difficulty] += 1
  return { articles: { total: articles.list.length, bySection }, problems: { total: problems.list.length, byDifficulty } }
}

// fails fast like the other content: a missing or bad file stops the deploy instead of serving a broken first screen
// returns the body and ETag precomputed, so requests do no work
const loadSite = (file, articles, problems) => {
  if (!fs.existsSync(file)) throw new Error(`Site load failed:\n- site file not found: ${file}`)
  let obj
  try {
    obj = JSON.parse(fs.readFileSync(file, 'utf8'))
  } catch (err) {
    throw new Error(`Site load failed:\n- invalid JSON (${err.message})`)
  }
  const errors = validateSite(obj, 'site.json')
  if (errors.length) throw new Error(`Site load failed:\n${errors.map((e) => `- ${e}`).join('\n')}`)

  const body = { ...obj, counts: countContent(articles, problems) }
  const json = JSON.stringify(body)
  return { data: body, json, etag: etagOf(json) }
}

module.exports = { loadSite }
