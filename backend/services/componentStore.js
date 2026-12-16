// service: loads the components file once at startup; the body and ETag are built here so requests do no work
const fs = require('fs')
const { validateComponents } = require('../models/Component')
const { etagOf } = require('./contentStore')

// fails fast like the other content: a missing or bad file stops the deploy instead of serving an empty sidebar
// ids is the Set the canvas validator checks every node against; it holds retired components too, so an old saved canvas still saves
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
  return { data: obj, json, etag: etagOf(json), ids: new Set(obj.components.map((c) => c.id)) }
}

module.exports = { loadComponents }
