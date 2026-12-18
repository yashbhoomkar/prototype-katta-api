// model: the article format (tech.katta.cc's, adopted as is) and a plain validator (no database, no Mongoose)
// An article file is { section, slug, group, no, tag, access, date, title, dek, body[] } (+ optional practice, sources) in
// content/articles/<section>/<slug>.json. The order of the reading path is content/articles/index.json, and the group names are
// content/articles/groups.json, both owned by tech.katta.cc's content; this model only checks that the files agree with them.
const { isText, isObject, isSlug } = require('./rules')

// the four sections; each is also a folder name under content/articles
// WHY: the web's section ids are the same strings, so the URL, the folder and the field can never disagree
const SECTIONS = ['concepts', 'components', 'interview-questions', 'real-systems']
// free = served in full to everyone; paid = served in full to a signed-in reader and as a preview to everyone else (when sign-in is required)
const ACCESS = ['free', 'paid']
// "9 Nov 2026": tech.katta.cc's display date. WHY a strict shape: the API derives an ISO date from it for sorting and the "New" tag, so a
// free-form date would silently become "Invalid Date" in the list
const DATE_REGEX = /^(\d{1,2}) ([A-Z][a-z]{2}) (\d{4})$/
const MONTHS = ['Jan', 'Feb', 'Mar', 'Apr', 'May', 'Jun', 'Jul', 'Aug', 'Sep', 'Oct', 'Nov', 'Dec']
// "to" of a lab card: a problem page or a challenge of tech.katta.cc's canvas
const LAB_TO = /^problems\/(?:challenge\/([a-z0-9-]+)|([a-z0-9][a-z0-9-]*))$/

// "9 Nov 2026" -> "2026-11-09", or null when the text is not a real calendar day
// WHY a round trip through Date: "31 Feb 2026" matches the pattern but is not a day, and Date would quietly roll it into March
const isoDate = (display) => {
  const m = typeof display === 'string' ? DATE_REGEX.exec(display) : null
  const month = m ? MONTHS.indexOf(m[2]) : -1
  if (month < 0) return null
  const d = new Date(Date.UTC(Number(m[3]), month, Number(m[1])))
  if (d.getUTCFullYear() !== Number(m[3]) || d.getUTCMonth() !== month || d.getUTCDate() !== Number(m[1])) return null
  return d.toISOString().slice(0, 10)
}

const isTextList = (v) => Array.isArray(v) && v.length > 0 && v.every(isText)

// one entry per block kind of the article body; each returns the problems with one block (empty = valid)
// WHY the kinds are tech.katta.cc's (not the problem blocks of models/blocks.js): the web renders these with tech.katta.cc's renderer, so a
// kind it cannot draw would be a blank hole in an article
const SCHEMAS = {
  h2: (b) => (isText(b.x) ? [] : ['x must be a non-empty string']),
  h3: (b) => (isText(b.x) ? [] : ['x must be a non-empty string']),
  p: (b) => (isText(b.x) ? [] : ['x must be a non-empty string']),
  analogy: (b) => (isText(b.x) ? [] : ['x must be a non-empty string']),
  list: (b) => (isTextList(b.items) ? [] : ['items must be a non-empty array of strings']),
  // WHY id is a slug: it is looked up in the web's figure manifest, and a typo is caught by the web's own test of every article
  fig: (b) => [...(isSlug(b.id) ? [] : ['id must be a figure id (lowercase, digits, hyphens)']), ...(isText(b.cap) ? [] : ['cap must be a non-empty string'])],
  // the "example system" card has no fields: it is filled from content/articles/example.json
  example: () => [],
  type: (b) => {
    const e = ['name', 'kind', 'what', 'use', 'avoid', 'ex'].filter((k) => !isText(b[k])).map((k) => `${k} must be a non-empty string`)
    if (b.like !== undefined && !isText(b.like)) e.push('like must be a non-empty string when present')
    if (b.more !== undefined && !isTextList(b.more)) e.push('more must be a non-empty array of strings when present')
    return e
  },
  code: (b) => ['label', 'x', 'say'].filter((k) => !isText(b[k])).map((k) => `${k} must be a non-empty string`),
  table: (b) => {
    const e = []
    if (!isTextList(b.head)) return ['head must be a non-empty array of strings']
    if (b.label !== undefined && !isText(b.label)) e.push('label must be a non-empty string when present')
    if (!Array.isArray(b.rows) || b.rows.length === 0) e.push('rows must be a non-empty array')
    // WHY: a short or long row would misalign the rendered table
    else if (!b.rows.every((r) => Array.isArray(r) && r.length === b.head.length && r.every(isText))) e.push(`every row must have ${b.head.length} non-empty cells`)
    return e
  },
  lab: (b) => {
    const e = []
    if (!isText(b.x)) e.push('x must be a non-empty string')
    if (b.go !== undefined && !isText(b.go)) e.push('go must be a non-empty string when present')
    // WHY: "to" becomes part of an address, so only the two known shapes are allowed
    if (!LAB_TO.test(typeof b.to === 'string' ? b.to : '')) e.push('to must be "problems/<slug>" or "problems/challenge/<id>"')
    return e
  },
  // a "go deeper" fold holds more blocks, checked with the same rules (see validateBlocks)
  more: (b) => (isText(b.label) ? [] : ['label must be a non-empty string']),
}
const BLOCK_TYPES = Object.keys(SCHEMAS)

// returns errors (not throws) so the caller can merge them with the rest of its file's errors; where is the path, like "body"
const validateBlocks = (blocks, where) => {
  if (!Array.isArray(blocks) || blocks.length === 0) return [`${where} must be a non-empty array`]
  const errors = []
  blocks.forEach((b, i) => {
    if (!isObject(b) || !BLOCK_TYPES.includes(b.t)) {
      errors.push(`${where}[${i}].t must be one of ${BLOCK_TYPES.join(', ')}`)
      return
    }
    SCHEMAS[b.t](b).forEach((msg) => errors.push(`${where}[${i}] (${b.t}): ${msg}`))
    // WHY: a fold holds blocks that follow the same rules, so it is checked by the same function
    if (b.t === 'more') errors.push(...validateBlocks(b.body, `${where}[${i}].body`))
  })
  return errors
}

// collects every error instead of stopping at the first, so one deploy attempt shows all problems
// file is the path under the content dir, like "concepts/caching.json"
const validateArticle = (obj, file) => {
  const errors = []
  const fail = (msg) => errors.push(`${file}: ${msg}`)
  if (!isObject(obj)) return [`${file}: must be a JSON object`]

  // slug and section are tied to the path so URLs and folders can never disagree
  const [folder, base] = file.split('/')
  const name = base.replace(/\.json$/, '')
  if (!isSlug(obj.slug)) fail('slug must match ^[a-z0-9][a-z0-9-]{0,63}$')
  else if (obj.slug !== name) fail(`slug "${obj.slug}" must equal the file name "${name}"`)
  if (!SECTIONS.includes(obj.section)) fail(`section must be one of ${SECTIONS.join(', ')}`)
  else if (obj.section !== folder) fail(`section "${obj.section}" must equal the folder name "${folder}"`)

  if (!isText(obj.group)) fail('group must be a non-empty string')
  if (!ACCESS.includes(obj.access)) fail(`access must be one of ${ACCESS.join(', ')}`)
  if (isoDate(obj.date) === null) fail('date must be a real day like "9 Nov 2026"')
  // the page header and the list row need these; empty text would render a blank card
  for (const key of ['no', 'tag', 'title', 'dek']) if (!isText(obj[key])) fail(`${key} must be a non-empty string`)

  validateBlocks(obj.body, 'body').forEach(fail)

  // sources are optional (25 of tech.katta.cc's articles have them); a link readers could click must be https
  if (obj.sources !== undefined) {
    if (!Array.isArray(obj.sources)) fail('sources must be an array')
    else {
      obj.sources.forEach((s, i) => {
        if (!isObject(s) || !isText(s.label) || !/^https:\/\//.test(s.url)) fail(`sources[${i}] needs a label and an https:// url`)
      })
    }
  }
  return errors
}

// needs the whole set (and the two index files), so it runs after every file is loaded
// WHY: the index is the reading order and the groups file names the groups; a file the index omits would be unreachable from the lists, and
// a group the file does not name would show as a raw id
const validateSet = (articles, index, groups, links) => {
  const errors = []
  const key = (a) => `${a.section}/${a.slug}`
  const have = new Set(articles.map(key))
  if (!Array.isArray(index) || !index.every((e) => typeof e === 'string')) return ['index.json: articles must be an array of "<section>/<slug>"']
  const listed = new Set()
  for (const e of index) {
    if (listed.has(e)) errors.push(`index.json: "${e}" is listed twice`)
    listed.add(e)
    if (!have.has(e)) errors.push(`index.json: "${e}" has no article file`)
  }
  for (const k of have) if (!listed.has(k)) errors.push(`index.json: "${k}" is missing from the reading order`)
  for (const a of articles) {
    const known = groups && Array.isArray(groups[a.section]) ? groups[a.section].map((g) => g[0]) : []
    if (!known.includes(a.group)) errors.push(`${a.section}/${a.slug}.json: group "${a.group}" is not in groups.json`)
  }
  // every lab card must have an entry in problem-links.json, so a new card cannot silently lead nowhere
  // WHY: tech.katta.cc's cards name its own problems and challenges; the prototype has different problems, and the file is where each is mapped
  for (const a of articles) {
    const visit = (blocks, where) => blocks.forEach((b, j) => {
      if (b.t === 'lab' && typeof b.to === 'string' && !Object.hasOwn(links || {}, b.to.replace(/^problems\//, ''))) errors.push(`${a.section}/${a.slug}.json: ${where}[${j}] lab "${b.to}" is not in problem-links.json`)
      if (b.t === 'more') visit(b.body, `${where}[${j}].body`)
    })
    visit(a.body, 'body')
  }
  return errors
}

module.exports = { SECTIONS, ACCESS, BLOCK_TYPES, validateArticle, validateBlocks, validateSet, isoDate }
