// model: the block registry shared by articles and problems, so a new block type is one entry here
const { isText, isObject } = require('./rules')

// helpers shared by the field checks below; each returns true when the value is acceptable
// WHY: one definition of "a list of text" keeps every block type agreeing on what empty means
const isTextList = (v) => Array.isArray(v) && v.every(isText)
const isNonEmptyTextList = (v) => isTextList(v) && v.length > 0

// each entry returns the problems with one block (empty = valid); the key is the block kind the frontend renders
// WHY: field shapes follow the article spec (12-ARTICLE-TEMPLATE.md), and the one text field is "x" everywhere so the frontend reads a single name
const SCHEMAS = {
  p: (b) => (isText(b.x) ? [] : ['x must be a non-empty string']),
  h3: (b) => (isText(b.x) ? [] : ['x must be a non-empty string']),
  list: (b) => {
    const e = []
    if (!isNonEmptyTextList(b.items)) e.push('items must be a non-empty array of strings')
    if (b.ordered !== undefined && typeof b.ordered !== 'boolean') e.push('ordered must be a boolean')
    return e
  },
  code: (b) => {
    const e = []
    if (!isText(b.lang)) e.push('lang must be a non-empty string')
    if (!isText(b.x)) e.push('x must be a non-empty string')
    return e
  },
  figure: (b) => {
    const e = []
    // WHY: src becomes an <img> address, so only our own paths or https are allowed; "//host" would be protocol-relative and leave the site
    if (!isText(b.src) || !/^(\/(?!\/)|https:\/\/)/.test(b.src)) e.push('src must start with / or https://')
    if (!isText(b.alt)) e.push('alt must be a non-empty string')
    if (b.caption !== undefined && !isText(b.caption)) e.push('caption must be a non-empty string when present')
    return e
  },
  table: (b) => {
    const e = []
    if (!isNonEmptyTextList(b.columns)) e.push('columns must be a non-empty array of strings')
    if (!Array.isArray(b.rows) || b.rows.length === 0) e.push('rows must be a non-empty array')
    else {
      b.rows.forEach((r, i) => {
        // WHY: a short or long row would misalign the rendered table
        if (!Array.isArray(r) || !r.every((c) => typeof c === 'string')) e.push(`rows[${i}] must be an array of strings`)
        else if (Array.isArray(b.columns) && r.length !== b.columns.length) e.push(`rows[${i}] must have ${b.columns.length} cells`)
      })
    }
    return e
  },
  numbers: (b) => {
    const e = []
    if (!Array.isArray(b.items) || b.items.length === 0) return ['items must be a non-empty array']
    b.items.forEach((it, i) => {
      if (!isObject(it) || !isText(it.label) || !isText(it.value)) e.push(`items[${i}] needs a label and a value`)
      else if (it.note !== undefined && typeof it.note !== 'string') e.push(`items[${i}].note must be a string`)
    })
    return e
  },
  pitfall: (b) => {
    const e = []
    if (!isText(b.title)) e.push('title must be a non-empty string')
    if (!isText(b.x)) e.push('x must be a non-empty string')
    return e
  },
  options: (b) => {
    const e = []
    if (!isText(b.question)) e.push('question must be a non-empty string')
    if (!isText(b.pick)) e.push('pick must be a non-empty string')
    if (!isText(b.why)) e.push('why must be a non-empty string')
    if (!Array.isArray(b.options) || b.options.length === 0) e.push('options must be a non-empty array')
    else {
      b.options.forEach((o, i) => {
        if (!isObject(o) || !isText(o.name) || !isText(o.how) || !isTextList(o.pros) || !isTextList(o.cons)) {
          e.push(`options[${i}] needs name, how, pros[] and cons[]`)
        } else if (o.cloud !== undefined && typeof o.cloud !== 'string') e.push(`options[${i}].cloud must be a string`)
      })
    }
    return e
  },
  lab: (b) => {
    const e = []
    if (!isText(b.problem)) e.push('problem must be a non-empty string')
    if (!isText(b.x)) e.push('x must be a non-empty string')
    return e
  },
}

// the block kinds the frontend knows how to render; anything else would break the page, so reject it at load
const BLOCK_TYPES = Object.keys(SCHEMAS)

// returns errors (not throws) so the caller can merge them with the rest of its file's errors
// where is the path to the array, like "sections[0].blocks", so each error says where to look
const validateBlocks = (blocks, where) => {
  if (!Array.isArray(blocks)) return [`${where} must be an array`]
  const errors = []
  blocks.forEach((b, j) => {
    if (!isObject(b) || !BLOCK_TYPES.includes(b.t)) {
      errors.push(`${where}[${j}].t must be one of ${BLOCK_TYPES.join(', ')}`)
      return
    }
    // WHY: every field problem is listed with its block path so a bad block is fixed in one pass
    SCHEMAS[b.t](b).forEach((msg) => errors.push(`${where}[${j}] (${b.t}): ${msg}`))
  })
  return errors
}

module.exports = { BLOCK_TYPES, validateBlocks }
