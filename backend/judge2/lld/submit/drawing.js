'use strict'
// Why this file exists: the canvas the LLD judge reads on Submit is built here from the drawing that passed Submit for HLD, never taken from the reader, so
// nobody can pass the HLD with one drawing and be judged on another. The reader sends only what each part's file is called. The page's Run builds the same
// canvas in the browser (the web's judge2/lld/model.js judgeInput, held to this module by a test there).
const { fileExtension, SIZE_KEYS, CLIENT_KIND } = require('../build/canvas')

// Why closed: the blocks that have a simulator. Any other part of a drawing has no file and is left out of the judging, with its arrows
const SIMULATED = Object.freeze([
  'server', 'function', 'worker', 'scheduler', 'sql-database', 'wide-column-database', 'key-value-store', 'document-database', 'object-storage',
  'search-engine', 'cache', 'queue', 'pubsub', 'event-stream', 'load-balancer', 'api-gateway', 'cdn', 'waf', 'dns', 'external-service',
])
// Why this shape: a part's name is its file's name, a Python module name and a variable in other parts' code (the page's paths.js shape)
const NAME = /^[a-z][a-z0-9_]{0,40}$/
// Why from the arrows: what a worker or function reads, and what starts a function, are drawn and not typed (24-FORMATS.md sections 11 and 12)
const SOURCES = new Set(['queue', 'event-stream'])
const TRIGGERS = Object.freeze({ queue: 'queue', pubsub: 'pubsub', scheduler: 'schedule' })

const isObject = (v) => v !== null && typeof v === 'object' && !Array.isArray(v)

const settingsOf = (block, feeds) => {
  if (block !== 'worker' && block !== 'function') return null
  const source = feeds.find((f) => SOURCES.has(f.block))
  const by = block === 'function' ? feeds.find((f) => Object.hasOwn(TRIGGERS, f.block)) : null
  if (!source && !by) return null
  return { ...(by && { trigger: TRIGGERS[by.block] }), ...(source && { source: source.id }) }
}

// drawing: the checked HLD drawing { parts, arrows }; names: { drawing part id: file name without extension } for every part with a simulator;
// blockOf: component id -> generic block (content/components.json). -> { canvas: { parts, arrows } } or { error }
// Why only kind, zone, sizes and caller are read from a part: they are what the gate's hash covers, so whatever else a reader adds changes nothing
function canvasFromDrawing({ drawing, names, blockOf }) {
  if (!isObject(names)) return { error: 'names must say what the file of each part is called' }
  // drawing id -> { id, block } in the judged canvas
  const judged = new Map()
  const parts = []
  for (const p of drawing.parts) {
    if (judged.has(p.id)) return { error: 'two parts of the drawing have the same id' }
    const block = blockOf(p.kind) || p.kind
    if (block === CLIENT_KIND) {
      judged.set(p.id, { id: `client_${p.id}`, block })
      parts.push({ id: `client_${p.id}`, kind: CLIENT_KIND, caller: p.caller ?? null })
      continue
    }
    if (!SIMULATED.includes(block)) continue
    const name = Object.hasOwn(names, p.id) ? names[p.id] : undefined
    // Why not 'main': main.py is the front door, which the judge writes itself
    if (typeof name !== 'string' || !NAME.test(name) || name === 'main') return { error: 'every part needs a file name of lower case letters, digits and _' }
    judged.set(p.id, { id: name, block })
    const sizes = p.sizes && Object.fromEntries(SIZE_KEYS.filter((k) => p.sizes[k] !== undefined).map((k) => [k, p.sizes[k]]))
    parts.push({ id: name, kind: block, file: `${name}${fileExtension(block)}`, ...(sizes && { sizes }), ...(p.zone && { zone: p.zone }) })
  }
  // Why refused: a name for a part the drawing does not have would be a part the reader added
  if (Object.keys(names).some((id) => !judged.has(id) || judged.get(id).block === CLIENT_KIND)) return { error: 'names has a part that the drawing does not have' }
  // Why checked over all parts together: two files of one name, or a part named like a caller, would be judged as one part
  if (new Set(parts.map((p) => p.id)).size !== parts.length) return { error: 'two parts have the same file name' }
  const arrows = []
  const feeds = new Map()
  for (const a of drawing.arrows) {
    const from = judged.get(a.from)
    const to = judged.get(a.to)
    if (!from || !to) continue
    arrows.push({ from: from.id, to: to.id })
    if (from.block === CLIENT_KIND) continue
    if (!feeds.has(to.id)) feeds.set(to.id, [])
    feeds.get(to.id).push(from)
  }
  for (const part of parts) {
    const settings = settingsOf(part.kind, feeds.get(part.id) || [])
    if (settings) part.settings = settings
  }
  return { canvas: { parts, arrows } }
}

module.exports = { canvasFromDrawing, SIMULATED }
