// service: the generic loader behind articles and problems; reads files once at startup and indexes them in memory
const fs = require('fs')
const path = require('path')
const crypto = require('crypto')

// the ETag is a hash of the exact body, so it changes only when the content does; shared so list caches use the same form
const etagOf = (json) => `"${crypto.createHash('sha1').update(json).digest('hex')}"`

// lists every file as { file, full }, where file is the path under dir and the errors say where to look
// nested = <folder>/<name>.json (articles); flat = <name>.json (problems)
const listFiles = (dir, layout, errors) => {
  const files = []
  const visit = (rel) => {
    for (const name of fs.readdirSync(path.join(dir, rel))) {
      // skip dotfiles and dotfolders (.git, .DS_Store) that aren't content
      if (name.startsWith('.')) continue
      files.push(rel ? `${rel}/${name}` : name)
    }
  }
  if (layout === 'flat') visit('')
  else {
    for (const folder of fs.readdirSync(dir, { withFileTypes: true })) {
      // stray files and dotfolders at the top aren't content
      if (!folder.isDirectory() || folder.name.startsWith('.')) continue
      visit(folder.name)
    }
  }
  // anything else in a content folder is likely a mistake, so it fails fast instead of being silently ignored
  return files.filter((file) => {
    if (fs.statSync(path.join(dir, file)).isDirectory() || !file.endsWith('.json')) {
      errors.push(`${file}: only .json files are allowed`)
      return false
    }
    return true
  })
}

// everything is validated before anything is served, so bad content stops the deploy rather than reaching readers
// validate(obj, file) => errors; check(items) => errors needs the whole set; build(item, context) => { meta, body } is what gets served
// compare orders the validated items (it runs before build, so build can know each item's neighbours, which problem prev/next needs);
// context is { index, items, bySlug }: the item's place in that sorted order, the sorted items, and a slug lookup built once for all of them
// label names the content in the error message
const loadContent = (dir, { validate, layout = 'flat', check = () => [], build, compare, label = 'Content' }) => {
  const errors = []
  const loaded = []

  // a wrong content dir would otherwise boot an empty site that looks healthy
  if (!fs.existsSync(dir)) throw new Error(`${label} load failed:\n- content directory not found: ${dir}`)

  for (const file of listFiles(dir, layout, errors)) {
    // a syntax error is reported with its file instead of crashing on the first one
    let obj
    try {
      obj = JSON.parse(fs.readFileSync(path.join(dir, file), 'utf8'))
    } catch (err) {
      errors.push(`${file}: invalid JSON (${err.message})`)
      continue
    }
    const fileErrors = validate(obj, file)
    // only items that passed validation are kept
    if (fileErrors.length) errors.push(...fileErrors)
    else loaded.push({ file, obj })
  }

  // duplicate slugs would make one item unreachable behind another
  const seen = new Set()
  for (const { file, obj } of loaded) {
    if (seen.has(obj.slug)) errors.push(`${file}: duplicate slug "${obj.slug}"`)
    seen.add(obj.slug)
  }
  errors.push(...check(loaded.map((l) => l.obj)))

  // throw once with every problem listed so one deploy attempt shows all fixes
  if (errors.length) throw new Error(`${label} load failed:\n${errors.map((e) => `- ${e}`).join('\n')}`)

  // sorted before building (not after) because a body may name its neighbours; compare only reads fields the file itself has
  const items = loaded.map((l) => l.obj).sort(compare)
  const itemsBySlug = new Map(items.map((item) => [item.slug, item]))
  // precompute the body and ETag once so requests do no work; data keeps the validated file for cross-checks
  const entries = items.map((obj, index) => {
    const { meta, body } = build(obj, { index, items, bySlug: itemsBySlug })
    const json = JSON.stringify(body)
    return { ...meta, data: obj, json, etag: etagOf(json) }
  })

  // Map for O(1) lookups by slug, list for ordered listing
  const bySlug = new Map(entries.map((e) => [e.slug, e]))
  return { bySlug, list: entries }
}

module.exports = { loadContent, etagOf }
