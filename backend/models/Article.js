// model: the article format and a plain validator (no database, no Mongoose)
const TYPES = ['concept', 'component', 'design', 'real-system']
const BLOCK_TYPES = ['p', 'h3', 'list', 'code', 'figure', 'table', 'numbers', 'pitfall', 'options', 'lab']
const SLUG_REGEX = /^[a-z0-9][a-z0-9-]{0,63}$/
const SERIES_REGEX = /^\d{2}\.\d{2}$/
const DATE_REGEX = /^\d{4}-\d{2}-\d{2}$/

const isText = (v) => typeof v === 'string' && v.trim() !== ''
const isObject = (v) => typeof v === 'object' && v !== null && !Array.isArray(v)

// file is the path under the content dir, like "concept/caching.json"
const validateArticle = (obj, file) => {
  const errors = []
  const fail = (msg) => errors.push(`${file}: ${msg}`)
  if (!isObject(obj)) return [`${file}: must be a JSON object`]

  const [folder, base] = file.split('/')
  const name = base.replace(/\.json$/, '')

  if (!isText(obj.slug) || !SLUG_REGEX.test(obj.slug)) fail('slug must match ^[a-z0-9][a-z0-9-]{0,63}$')
  else if (obj.slug !== name) fail(`slug "${obj.slug}" must equal the file name "${name}"`)

  if (!TYPES.includes(obj.type)) fail(`type must be one of ${TYPES.join(', ')}`)
  else if (obj.type !== folder) fail(`type "${obj.type}" must equal the folder name "${folder}"`)

  if (typeof obj.series !== 'string' || !SERIES_REGEX.test(obj.series)) fail('series must look like "04.01"')
  if (typeof obj.updated !== 'string' || !DATE_REGEX.test(obj.updated) || Number.isNaN(Date.parse(obj.updated))) {
    fail('updated must be a YYYY-MM-DD date')
  }
  for (const key of ['title', 'dek', 'scenario']) {
    if (!isText(obj[key])) fail(`${key} must be a non-empty string`)
  }

  if (!Array.isArray(obj.sections) || obj.sections.length === 0) fail('sections must be a non-empty array')
  else {
    obj.sections.forEach((s, i) => {
      if (!isObject(s) || !isText(s.heading) || !Array.isArray(s.blocks)) {
        return fail(`sections[${i}] needs a heading string and a blocks array`)
      }
      s.blocks.forEach((b, j) => {
        if (!isObject(b) || !BLOCK_TYPES.includes(b.t)) {
          fail(`sections[${i}].blocks[${j}].t must be one of ${BLOCK_TYPES.join(', ')}`)
        }
      })
    })
  }

  if (!Array.isArray(obj.onTheCloud)) fail('onTheCloud must be an array')
  else {
    obj.onTheCloud.forEach((row, i) => {
      for (const key of ['need', 'aws', 'gcp', 'azure', 'note']) {
        if (!isObject(row) || typeof row[key] !== 'string') fail(`onTheCloud[${i}].${key} must be a string`)
      }
    })
  }

  if (!Array.isArray(obj.takeaways) || obj.takeaways.length < 3 || obj.takeaways.length > 5) {
    fail('takeaways must be an array of 3 to 5 strings')
  } else if (!obj.takeaways.every(isText)) fail('takeaways must all be non-empty strings')

  if (!isObject(obj.related) || !Array.isArray(obj.related.before) || !Array.isArray(obj.related.next)) {
    fail('related must be { before: [slugs], next: [slugs] }')
  } else if (![...obj.related.before, ...obj.related.next].every((s) => typeof s === 'string')) {
    fail('related slugs must be strings')
  }

  if (!Array.isArray(obj.sources)) fail('sources must be an array')
  else {
    obj.sources.forEach((s, i) => {
      if (!isObject(s) || !isText(s.title) || !isText(s.url)) fail(`sources[${i}] needs a title and a url`)
    })
  }

  return errors
}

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

module.exports = { TYPES, BLOCK_TYPES, validateArticle, validateRelated }
