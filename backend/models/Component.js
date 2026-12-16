// model: the components file format (API-DESIGN 3.3.2) and a plain validator (no database, no Mongoose)
const { isText, isObject } = require('./rules')

// block ids and the name part of a service id: lowercase and URL-safe, so they are safe inside a canvas and in search
const NAME_REGEX = /^[a-z0-9-]+$/
// titles and summaries are shown in a narrow sidebar, so they are kept short
const TITLE_MAX = 60
const SUMMARY_MAX = 160
// aliases are search words; more than this is keyword stuffing and bloats the list every visitor downloads
const ALIASES_MAX = 12

const TOP_KEYS = ['categories', 'providers', 'components']
const COMPONENT_KEYS = ['id', 'title', 'category', 'provider', 'block', 'aliases', 'summary', 'docs', 'retired']

// a service's "docs" link opens from the sidebar, so it may only point at a provider's own pages: a typo or a hijacked
// link then cannot send readers to another site, and a list of prefixes is simple to extend when a provider moves its docs
const DOCS_PREFIXES = [
  'https://aws.amazon.com/',
  'https://docs.aws.amazon.com/',
  'https://cloud.google.com/',
  'https://firebase.google.com/',
  'https://learn.microsoft.com/',
  'https://azure.microsoft.com/',
]
// a generous cap so one runaway value cannot bloat the list every visitor downloads
const DOCS_MAX = 200

// true when the value is an https link on an official provider domain; a prefix must be followed by something, and
// whitespace is refused because a link with a space or newline in it is a broken or smuggled one
const isOfficialDocsUrl = (v) =>
  typeof v === 'string' && v.length <= DOCS_MAX && !/\s/.test(v) && DOCS_PREFIXES.some((p) => v.startsWith(p) && v.length > p.length)

// a category or provider is just { id, title }; one checker so they cannot drift apart
// returns the set of ids it accepted, which the component checks use
const checkLabels = (list, name, fail) => {
  const ids = new Set()
  if (!Array.isArray(list) || list.length === 0) {
    fail(`${name} must be a non-empty array`)
    return ids
  }
  list.forEach((item, i) => {
    const path = `${name}[${i}]`
    if (!isObject(item)) return fail(`${path} must be an object`)
    if (typeof item.id !== 'string' || !NAME_REGEX.test(item.id)) fail(`${path}.id must match ${NAME_REGEX.source}`)
    else if (ids.has(item.id)) fail(`${path}.id "${item.id}" is duplicated`)
    else ids.add(item.id)
    if (!isText(item.title) || item.title.length > TITLE_MAX) fail(`${path}.title must be a non-empty string of at most ${TITLE_MAX} characters`)
    for (const key of Object.keys(item)) if (key !== 'id' && key !== 'title') fail(`${path}.${key} is not a known field`)
  })
  return ids
}

// collects every error instead of stopping at the first, so one deploy attempt shows all problems
// file is the file name, used to say where to look
const validateComponents = (obj, file) => {
  const errors = []
  const fail = (msg) => errors.push(`${file}: ${msg}`)
  // nothing below works on a non-object, so stop here
  if (!isObject(obj)) return [`${file}: must be a JSON object`]
  for (const key of Object.keys(obj)) if (!TOP_KEYS.includes(key)) fail(`${key} is not a known field`)

  const categoryIds = checkLabels(obj.categories, 'categories', fail)
  const providerIds = checkLabels(obj.providers, 'providers', fail)
  if (!Array.isArray(obj.components) || obj.components.length === 0) {
    fail('components must be a non-empty array')
    return errors
  }

  // ids and blocks are collected first so a service may be listed before the block it names
  const seen = new Set()
  const blockIds = new Set()
  for (const c of obj.components) {
    if (isObject(c) && typeof c.id === 'string' && c.provider === null) blockIds.add(c.id)
  }

  obj.components.forEach((c, i) => {
    const path = `components[${i}]`
    if (!isObject(c)) return fail(`${path} must be an object`)
    for (const key of Object.keys(c)) if (!COMPONENT_KEYS.includes(key)) fail(`${path}.${key} is not a known field`)

    // ids are what saved canvases point at, so a duplicate would make two parts one
    if (typeof c.id !== 'string') fail(`${path}.id must be a string`)
    else if (seen.has(c.id)) fail(`${path}.id "${c.id}" is duplicated`)
    else seen.add(c.id)
    const name = typeof c.id === 'string' ? `${path} (${c.id.slice(0, 40)})` : path

    if (!isText(c.title) || c.title.length > TITLE_MAX) fail(`${name}.title must be a non-empty string of at most ${TITLE_MAX} characters`)
    if (!isText(c.summary) || c.summary.length > SUMMARY_MAX) fail(`${name}.summary must be a non-empty string of at most ${SUMMARY_MAX} characters`)
    if (typeof c.category !== 'string' || !categoryIds.has(c.category)) fail(`${name}.category must be one of the categories`)
    // docs is required for a service and refused on a block: a block is a generic idea with no single official page,
    // while every service must let a reader check its name where the provider publishes it
    if (c.provider === null) {
      if (c.docs !== undefined) fail(`${name}.docs is not allowed on a generic block`)
    } else if (!isOfficialDocsUrl(c.docs)) {
      fail(`${name}.docs must be an https link of at most ${DOCS_MAX} characters on an official provider domain (${DOCS_PREFIXES.join(' ')})`)
    }
    if (c.retired !== undefined && typeof c.retired !== 'boolean') fail(`${name}.retired must be true or false when present`)

    // lowercase and unique so the browser's search can compare them without normalising and a word is never listed twice
    if (!Array.isArray(c.aliases) || c.aliases.length > ALIASES_MAX) fail(`${name}.aliases must be an array of at most ${ALIASES_MAX} items`)
    else {
      const words = new Set()
      c.aliases.forEach((a, j) => {
        if (!isText(a) || a !== a.trim() || a !== a.toLowerCase()) fail(`${name}.aliases[${j}] must be a lowercase, trimmed, non-empty string`)
        else if (words.has(a)) fail(`${name}.aliases[${j}] "${a}" is duplicated`)
        else words.add(a)
      })
    }

    // the two levels: a block has no provider and no block; a service has both, and its block must exist
    if (c.provider === null) {
      if (typeof c.id === 'string' && !NAME_REGEX.test(c.id)) fail(`${name}.id of a generic block must match ${NAME_REGEX.source}`)
      if (c.block !== null) fail(`${name}.block must be null for a generic block`)
    } else if (typeof c.provider !== 'string' || !providerIds.has(c.provider)) {
      fail(`${name}.provider must be null or one of the providers`)
    } else {
      // the id starts with the provider so ids from different clouds can never collide
      if (typeof c.id === 'string' && !(c.id.startsWith(`${c.provider}.`) && NAME_REGEX.test(c.id.slice(c.provider.length + 1)))) {
        fail(`${name}.id of a service must look like ${c.provider}.<name>`)
      }
      if (typeof c.block !== 'string' || !blockIds.has(c.block)) fail(`${name}.block must be the id of a generic block`)
    }
  })
  return errors
}

module.exports = { validateComponents, NAME_REGEX, DOCS_PREFIXES }
