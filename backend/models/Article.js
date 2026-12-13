// model: the article format and a plain validator (no database, no Mongoose)
// the four article kinds; each is also a folder name under content/articles
const TYPES = ['concept', 'component', 'design', 'real-system']
// the block kinds the frontend knows how to render; anything else would break the page, so reject it at load
const BLOCK_TYPES = ['p', 'h3', 'list', 'code', 'figure', 'table', 'numbers', 'pitfall', 'options', 'lab']
// lowercase URL-safe slug, no leading hyphen, max 64 chars, so slugs are safe in URLs and file names
const SLUG_REGEX = /^[a-z0-9][a-z0-9-]{0,63}$/
// "04.01" style: the sort key that orders articles into a reading path
const SERIES_REGEX = /^\d{2}\.\d{2}$/
// strict YYYY-MM-DD so dates sort and display consistently (Date.parse alone accepts many formats)
const DATE_REGEX = /^\d{4}-\d{2}-\d{2}$/

// whitespace-only strings count as empty, so blank content can't pass validation
const isText = (v) => typeof v === 'string' && v.trim() !== ''
// arrays and null are typeof 'object' too, so exclude them explicitly
const isObject = (v) => typeof v === 'object' && v !== null && !Array.isArray(v)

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
  if (!isText(obj.slug) || !SLUG_REGEX.test(obj.slug)) fail('slug must match ^[a-z0-9][a-z0-9-]{0,63}$')
  else if (obj.slug !== name) fail(`slug "${obj.slug}" must equal the file name "${name}"`)

  // same pairing for type and folder
  if (!TYPES.includes(obj.type)) fail(`type must be one of ${TYPES.join(', ')}`)
  else if (obj.type !== folder) fail(`type "${obj.type}" must equal the folder name "${folder}"`)

  // series and updated feed sorting and display, so malformed values fail the deploy
  if (typeof obj.series !== 'string' || !SERIES_REGEX.test(obj.series)) fail('series must look like "04.01"')
  if (typeof obj.updated !== 'string' || !DATE_REGEX.test(obj.updated) || Number.isNaN(Date.parse(obj.updated))) {
    fail('updated must be a YYYY-MM-DD date')
  }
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
      s.blocks.forEach((b, j) => {
        if (!isObject(b) || !BLOCK_TYPES.includes(b.t)) {
          fail(`sections[${i}].blocks[${j}].t must be one of ${BLOCK_TYPES.join(', ')}`)
        }
      })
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

module.exports = { TYPES, BLOCK_TYPES, validateArticle, validateRelated }
