// service: loads the components file once at startup; the body and ETag are built here so requests do no work
const fs = require('fs')
const { validateComponents } = require('../models/Component')
const { etagOf } = require('./contentStore')

// WHY a lookup built once: the canvas validator and the simulator both need "this component id -> its settings, role and model", and a service
// has none of its own (it uses its block's), so resolving that per node per request would repeat the same work on every save and every run
// the entry's `block` is the generic block's id (a block's own id for a block); `propsByKey` is a Map so a user-chosen key like
// "constructor" can never hit Object.prototype; `defaults` lets the engine read a setting that a canvas dropped for equalling its default
// the lookup holds retired components too, so an old saved canvas still saves; a services entry shares its block's props, so it costs nothing
const buildLookup = (components) => {
  const blocks = new Map()
  for (const c of components) {
    if (c.provider !== null) continue
    blocks.set(c.id, {
      id: c.id,
      title: c.title,
      block: c.id,
      role: c.role,
      props: c.props,
      propsByKey: new Map(c.props.map((p) => [p.key, p])),
      defaults: Object.fromEntries(c.props.map((p) => [p.key, p.default])),
      model: c.model,
    })
  }
  const lookup = new Map()
  for (const c of components) {
    lookup.set(c.id, c.provider === null ? blocks.get(c.id) : { ...blocks.get(c.block), id: c.id, title: c.title })
  }
  return lookup
}

// fails fast like the other content: a missing or bad file stops the deploy instead of serving an empty sidebar
// lookup is what validateCanvas and simulate take (see buildLookup); lookup.size is the number of components
const loadComponents = (file) => {
  if (!fs.existsSync(file)) throw new Error(`Component load failed:\n- components file not found: ${file}`)
  let obj
  try {
    obj = JSON.parse(fs.readFileSync(file, 'utf8'))
  } catch (err) {
    throw new Error(`Component load failed:\n- invalid JSON (${err.message})`)
  }
  const errors = validateComponents(obj, 'components.json')
  if (errors.length) throw new Error(`Component load failed:\n${errors.map((e) => `- ${e}`).join('\n')}`)

  const json = JSON.stringify(obj)
  return { data: obj, json, etag: etagOf(json), lookup: buildLookup(obj.components) }
}

module.exports = { loadComponents }
