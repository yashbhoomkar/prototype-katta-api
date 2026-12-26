'use strict'
// Why this file exists: the canvas the LLD judge reads on Submit is built here from the drawing that passed Submit for HLD, never taken from the reader, so
// nobody can pass the HLD with one drawing and be judged on another. The reader sends only what each part's file is called. The page's Run builds the same
// canvas in the browser (the web's judge2/lld/model.js judgeInput, held to this module by a test there).
const { fileExtension, SIZE_KEYS, CLIENT_KIND, entryArrows } = require('../build/canvas')

// Why closed: the blocks that have a simulator. Any other part of a drawing has no file and is left out of the judging, with its arrows
const SIMULATED = Object.freeze([
  'server', 'function', 'worker', 'scheduler', 'sql-database', 'wide-column-database', 'key-value-store', 'document-database', 'object-storage',
  'search-engine', 'cache', 'queue', 'pubsub', 'event-stream', 'load-balancer', 'api-gateway', 'cdn', 'waf', 'dns', 'external-service',
  'realtime-gateway', 'notification', 'workflow', 'file-storage', 'graph-database', 'time-series-database', 'vector-database', 'identity', 'secrets', 'ml-model', 'monitoring', 'data-warehouse', 'data-pipeline', 'coordination-service',
])
// Why this shape: a part's name is its file's name, a Python module name and a variable in other parts' code (the page's paths.js shape)
const NAME = /^[a-z][a-z0-9_]{0,40}$/
// Why from the arrows: what a worker or function reads, and what starts a function, are drawn and not typed (24-FORMATS.md sections 11 and 12)
const SOURCES = new Set(['queue', 'event-stream'])
const TRIGGERS = Object.freeze({ queue: 'queue', pubsub: 'pubsub', scheduler: 'schedule' })

const isObject = (v) => v !== null && typeof v === 'object' && !Array.isArray(v)

// Why by code unit: the gate's hash sorts parts and arrows, so the order they were sent in was never passed; the judged canvas and every
// "first feed" below must follow an order that the drawing alone fixes, or one HLD pass opens the gate for several judged designs
const byText = (a, b) => (a < b ? -1 : a > b ? 1 : 0)
const byId = (a, b) => byText(a.id, b.id)
const byEnds = (a, b) => byText(a.from, b.from) || byText(a.to, b.to)

// Why refused and not the first one taken: main.py lets a caller enter at one part, so with two the judge would silently pick one of them.
// The web shows the same words before Submit (model.js callerProblem)
const callerProblem = ({ parts, arrows }) => {
  // Why left out: a caller's socket to a realtime gateway sends no request into the design (build/canvas.js entryArrows)
  arrows = entryArrows(parts, arrows)
  const enters = new Map()
  for (const c of parts) {
    if (c.kind !== CLIENT_KIND || !c.caller) continue
    const at = JSON.stringify(arrows.filter((a) => a.from === c.id).map((a) => a.to).sort(byText))
    // Why skipped: a copy with no arrow sends nothing, so it chooses no entry
    if (at === '[]') continue
    if (enters.has(c.caller) && enters.get(c.caller) !== at) return `Two clients of the caller "${c.caller}" have arrows to different parts. A caller enters your design at one part, so point both at the same part`
    enters.set(c.caller, at)
  }
  return null
}

const settingsOf = (block, feeds) => {
  // Why apart: a pipeline reads a stream or a bucket, never a queue
  if (block === 'data-pipeline') {
    const from = feeds.find((f) => f.block === 'event-stream') || feeds.find((f) => f.block === 'object-storage')
    return from ? { source: from.id } : null
  }
  if (block !== 'worker' && block !== 'function') return null
  // Why a queue first for a function: it is the one feed that is both its trigger and its source, so the two name the same part
  const queue = block === 'function' ? feeds.find((f) => f.block === 'queue') : null
  const source = queue || feeds.find((f) => SOURCES.has(f.block))
  const by = block === 'function' ? queue || feeds.find((f) => Object.hasOwn(TRIGGERS, f.block)) : null
  if (!source && !by) return null
  return { ...(by && { trigger: TRIGGERS[by.block] }), ...(source && { source: source.id }) }
}

// drawing: the checked HLD drawing { parts, arrows }; names: { drawing part id: file name without extension } for every part with a simulator;
// blockOf: component id -> generic block (content/components.json). -> { canvas: { parts, arrows } } or { error }
// Why only kind, zone, sizes and caller are read from a part: they are what the gate's hash covers, so whatever else a reader adds changes nothing
function canvasFromDrawing({ drawing, names, blockOf, language }) {
  if (!isObject(names)) return { error: 'names must say what the file of each part is called' }
  // drawing id -> { id, block } in the judged canvas
  const judged = new Map()
  const parts = []
  for (const p of [...drawing.parts].sort(byId)) {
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
    const sizes = Object.fromEntries(SIZE_KEYS.filter((k) => p.sizes?.[k] !== undefined).map((k) => [k, p.sizes[k]]))
    // Why left out when empty: the hash reads no sizes and {} as one drawing, so both must give one canvas
    // Why the drawing's kind too: it is the component ("azure.blob-storage"), which says the part's cloud; the hash covers it
    parts.push({ id: name, kind: block, component: p.kind, file: `${name}${fileExtension(block, language)}`, ...(Object.keys(sizes).length && { sizes }), ...(p.zone && { zone: p.zone }) })
  }
  // Why refused: a name for a part the drawing does not have would be a part the reader added
  if (Object.keys(names).some((id) => !judged.has(id) || judged.get(id).block === CLIENT_KIND)) return { error: 'names has a part that the drawing does not have' }
  // Why checked over all parts together: two files of one name, or a part named like a caller, would be judged as one part
  if (new Set(parts.map((p) => p.id)).size !== parts.length) return { error: 'two parts have the same file name' }
  const arrows = []
  const feeds = new Map()
  // Why once each: the hash counts an arrow drawn twice once
  const seen = new Set()
  for (const a of [...drawing.arrows].sort(byEnds)) {
    const ends = JSON.stringify([a.from, a.to])
    if (seen.has(ends)) continue
    seen.add(ends)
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
  const refusal = callerProblem({ parts, arrows })
  return refusal ? { error: refusal } : { canvas: { parts, arrows } }
}

module.exports = { canvasFromDrawing, SIMULATED }
