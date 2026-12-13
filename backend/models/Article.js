// model: the article format and a plain validator (no database, no Mongoose)
const { isText, isObject, isDate, isSlug } = require('./rules')
const { BLOCK_TYPES, validateBlocks } = require('./blocks')
// the four article kinds; each is also a folder name under content/articles
const TYPES = ['concept', 'component', 'design', 'real-system']
// "04.01" style: the sort key that orders articles into a reading path
const SERIES_REGEX = /^\d{2}\.\d{2}$/
// collects every error instead of stopping at the first, so one deploy attempt shows all problems
// file is the path under the content dir, like "concept/caching.json"
const validateArticle = (obj, file) => {
  const errors = []
  // prefix with the file so each error says where to look
  const fail = (msg) => errors.push(`${file}: ${msg}`)
  // nothing below works on a non-object, so stop here
  if (!isObject(obj)) return [`${file}: must be a JSON object`]

  // slug and type are tied to the path so URLs and folders can never disagree
  const [folder, base] = file.split('/')
  const name = base.replace(/\.json$/, '')

  // a bad slug is checked first; the name match only makes sense for a valid one
  if (!isSlug(obj.slug)) fail('slug must match ^[a-z0-9][a-z0-9-]{0,63}$')
  else if (obj.slug !== name) fail(`slug "${obj.slug}" must equal the file name "${name}"`)

  // same pairing for type and folder
  if (!TYPES.includes(obj.type)) fail(`type must be one of ${TYPES.join(', ')}`)
  else if (obj.type !== folder) fail(`type "${obj.type}" must equal the folder name "${folder}"`)

  // series and updated feed sorting and display, so malformed values fail the deploy
  if (typeof obj.series !== 'string' || !SERIES_REGEX.test(obj.series)) fail('series must look like "04.01"')
  if (!isDate(obj.updated)) fail('updated must be a YYYY-MM-DD date')
  // the page header needs these; empty text would render a blank card
  for (const key of ['title', 'dek', 'scenario']) {
    if (!isText(obj[key])) fail(`${key} must be a non-empty string`)
  }

  // an article with no sections has nothing to read, and each block needs a known type to render
  if (!Array.isArray(obj.sections) || obj.sections.length === 0) fail('sections must be a non-empty array')
  else {
    obj.sections.forEach((s, i) => {
      if (!isObject(s) || !isText(s.heading) || !Array.isArray(s.blocks)) {
        return fail(`sections[${i}] needs a heading string and a blocks array`)
      }
      // block types come from the shared registry so articles and problems accept the same kinds
      validateBlocks(s.blocks, `sections[${i}].blocks`).forEach(fail)
    })
  }

  // the cloud table is rendered row by row; every cell must exist (empty string is fine)
  if (!Array.isArray(obj.onTheCloud)) fail('onTheCloud must be an array')
  else {
    obj.onTheCloud.forEach((row, i) => {
      for (const key of ['need', 'aws', 'gcp', 'azure', 'note']) {
        if (!isObject(row) || typeof row[key] !== 'string') fail(`onTheCloud[${i}].${key} must be a string`)
      }
    })
  }

  // 3 to 5 keeps the summary scannable
  if (!Array.isArray(obj.takeaways) || obj.takeaways.length < 3 || obj.takeaways.length > 5) {
    fail('takeaways must be an array of 3 to 5 strings')
  } else if (!obj.takeaways.every(isText)) fail('takeaways must all be non-empty strings')

  // related links drive the before/next navigation; shape is checked here, existence in validateRelated
  if (!isObject(obj.related) || !Array.isArray(obj.related.before) || !Array.isArray(obj.related.next)) {
    fail('related must be { before: [slugs], next: [slugs] }')
  } else if (![...obj.related.before, ...obj.related.next].every((s) => typeof s === 'string')) {
    fail('related slugs must be strings')
  }

  // sources keep claims checkable by reviewers
  if (!Array.isArray(obj.sources)) fail('sources must be an array')
  else {
    obj.sources.forEach((s, i) => {
      if (!isObject(s) || !isText(s.title) || !isText(s.url)) fail(`sources[${i}] needs a title and a url`)
      // WHY: the url becomes a link readers click, so "javascript:" and similar schemes must not load
      else if (!/^https:\/\//.test(s.url)) fail(`sources[${i}].url must start with https://`)
    })
  }

  return errors
}

// needs the whole set, so it runs after every file is loaded; a dangling link would be a dead end for readers
// run after everything has loaded: every related slug must be a real article
const validateRelated = (articles) => {
  const slugs = new Set(articles.map((a) => a.slug))
  const errors = []
  for (const a of articles) {
    for (const key of ['before', 'next']) {
      for (const slug of a.related[key]) {
        if (!slugs.has(slug)) errors.push(`${a.type}/${a.slug}.json: related.${key} slug "${slug}" does not exist`)
      }
    }
  }
  return errors
}

// a lab block opens a problem in the canvas; a dangling slug would be a dead button, so check it once problems have loaded
const validateLabProblems = (articles, problemSlugs) => {
  const errors = []
  for (const a of articles) {
    a.sections.forEach((s, i) => s.blocks.forEach((b, j) => {
      if (b.t === 'lab' && !problemSlugs.has(b.problem)) {
        errors.push(`${a.type}/${a.slug}.json: sections[${i}].blocks[${j}] lab problem "${b.problem}" does not exist`)
      }
    }))
  }
  return errors
}

module.exports = { TYPES, BLOCK_TYPES, validateArticle, validateRelated, validateLabProblems }
