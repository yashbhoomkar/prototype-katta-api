'use strict'
// Why this file exists: JUDGE.md 3 says what kind of file a canvas part has (from its role), 5.1 says which parts
// need one, and 5.2 says which calls the arrows allow. All three are questions about the canvas, so one module reads
// the canvas once into a "layout" and answers them; the compile stage, the static wiring check and the engine's runtime
// check (options.allow) all use the same layout and the same rule function, so they cannot disagree.
// Plain JavaScript with no Node-only APIs: the browser builds the same layout.

// The file kind of a part, from its block's role (JUDGE.md 3 table); null when the part has no file.
// spec: { role, block } from the components lookup (API-DESIGN 3.3.3)
const fileKindOf = (spec) => {
  if (!spec) return null
  switch (spec.role) {
    case 'compute':
      return 'service'
    case 'store':
      return 'schema'
    case 'cache':
      return 'cache'
    case 'queue':
      return 'topic'
    case 'fanout':
      // Why not the data pipeline: the JUDGE.md 3 table lists the queue, the event stream and pub/sub as topics; a pipeline
      // moves data between stores and has no message type or delivery mode to declare, so it is a part without a file
      return spec.block === 'data-pipeline' ? null : 'topic'
    case 'source':
      // the scheduler is a source like the client; only the scheduler has a file (which function runs, how often)
      return spec.block === 'scheduler' ? 'schedule' : null
    default:
      return null
  }
}

// the engine's names for the kinds (engine.js LOAD_ORDER): a schema file is a "store"
const ENGINE_KIND = { service: 'service', schema: 'store', cache: 'cache', topic: 'topic', schedule: 'schedule' }

// how a topic delivers (JUDGE.md 3.3): a queue gives each message to one consumer, the others to every consumer
const topicMode = (block) => (block === 'queue' ? 'queue' : block === 'event-stream' ? 'stream' : 'pubsub')

// Why the folder is the part's name: one folder is one machine (JUDGE.md 3.4), so `link_server/routes.py` is the part link_server, and a flat `link_server.py` is the
// part link_server too; the same name in the code (`call("link_server")`), in the results and on the canvas either way
const stemOf = (path) => (path.includes('/') ? path.slice(0, path.indexOf('/')) : path.slice(0, -3))

// the folder of a path, or null for a flat file
const folderOf = (path) => (path.includes('/') ? path.slice(0, path.indexOf('/')) : null)

// The other files of a part's folder: the helpers of its entry file (JUDGE.md 3.4), sorted. A flat file has no folder, so no helpers.
const helpersOf = (entry, files) => {
  const folder = typeof entry === 'string' ? folderOf(entry) : null
  if (folder === null) return []
  return Object.keys(files).filter((p) => p !== entry && p.startsWith(`${folder}/`)).sort()
}

// the parts a request may pass through without being a stop of its own (JUDGE.md 5.2: "through proxies only")
const PROXY_ROLES = new Set(['proxy'])
// a client reaches a function through whatever front it is drawn behind, a CDN included (a read answered by the CDN's
// misses still reaches the server); only the client check passes edge caches
const FRONT_ROLES = new Set(['proxy', 'edge-cache'])

// The file a part's name stands for in a message: the entry file of the part, or `<name>.py` when no part has that name (the old way of writing it)
const fileOf = (layout, name) => {
  const nodes = layout.byStem.get(name)
  return nodes && nodes.length && nodes[0].file ? nodes[0].file : `${name}.py`
}

// Reads the canvas once. Returns:
//   nodes: id -> { id, label, role, block, kind (file kind or null), stem (the part's name: the file name without .py, or the folder, or null), app, order }
//   byStem: stem -> [node] (the parts running one file; several only for services)
//   sinks: [node] (the outside services; which one is "payments" is not drawn, so any sink counts, see makeAllow)
//   out: id -> [ids] (arrows)
// lookup: Map component id -> { role, block }
const buildLayout = (canvas, lookup) => {
  const nodes = new Map()
  const byStem = new Map()
  const sinks = []
  const clients = []
  let order = 0
  for (const n of canvas.nodes || []) {
    const spec = lookup.get(n.component)
    const kind = fileKindOf(spec)
    const node = {
      id: n.id,
      label: n.label || null,
      component: n.component,
      role: spec ? spec.role : null,
      block: spec ? spec.block : null,
      kind,
      file: kind && typeof n.file === 'string' ? n.file : null,
      stem: kind && typeof n.file === 'string' ? stemOf(n.file) : null,
      app: typeof n.app === 'string' ? n.app : null,
      order: order++
    }
    nodes.set(n.id, node)
    if (node.stem) {
      if (!byStem.has(node.stem)) byStem.set(node.stem, [])
      byStem.get(node.stem).push(node)
    }
    if (node.role === 'sink') sinks.push(node)
    if (node.block === 'client') clients.push(node)
  }
  const out = new Map()
  for (const e of canvas.edges || []) {
    if (!out.has(e.from)) out.set(e.from, [])
    out.get(e.from).push(e.to)
  }
  return { nodes, byStem, sinks, clients, out, memo: new Map() }
}

// The parts reachable from one part: following arrows, passing through parts of the `pass` roles only. A reached part
// is in the set whether or not it passes on. Memoised per (start, pass): a design with 200 parts asks for the same start
// once per file kind and call, and the walk is bounded by the arrows (400).
const reach = (layout, startId, pass, passKey) => {
  const key = `${passKey}:${startId}`
  let seen = layout.memo.get(key)
  if (seen) return seen
  seen = new Set()
  const queue = [startId]
  const walked = new Set([startId])
  while (queue.length) {
    for (const to of layout.out.get(queue.pop()) || []) {
      seen.add(to)
      const n = layout.nodes.get(to)
      if (n && pass.has(n.role) && !walked.has(to)) {
        walked.add(to)
        queue.push(to)
      }
    }
  }
  layout.memo.set(key, seen)
  return seen
}

// The way from a client to one part, as part ids: the client, the fronts it passes (load balancers, gateways, CDNs), then the part. Null when no arrow
// leads there. Why a breadth-first walk: it finds the shortest way, so the "route" of a request shown to the reader is the plainest one the canvas has.
const pathTo = (layout, startId, targetId) => {
  const from = new Map([[startId, null]])
  const queue = [startId]
  while (queue.length) {
    const id = queue.shift()
    if (id === targetId) {
      const path = []
      for (let at = id; at !== null; at = from.get(at)) path.unshift(at)
      return path
    }
    // a part that is not a front ends the way: a request goes no further than the part it was sent to
    const n = layout.nodes.get(id)
    if (id !== startId && !(n && FRONT_ROLES.has(n.role))) continue
    for (const to of layout.out.get(id) || []) if (!from.has(to)) { from.set(to, id); queue.push(to) }
  }
  return null
}

// The parts the engine builds a world from: one per file in use (parts running one file are copies of one service), and the problem's outside services.
// Why here: Run, Submit and "Try an endpoint" must build the same world from the same canvas, so the list is made in one place.
const engineParts = (layout, sources, judge) => {
  const parts = []
  for (const [stem, nodes] of layout.byStem) {
    const n = nodes[0]
    if (typeof sources[n.file] !== 'string') continue
    parts.push({ name: stem, file: n.file, kind: ENGINE_KIND[n.kind], ...(n.kind === 'schema' && { store: n.block }), ...(n.kind === 'topic' && { mode: topicMode(n.block) }) })
  }
  for (const e of judge.externals || []) parts.push({ name: e.name, kind: 'external', mock: e.mock })
  return parts
}

const firstOf = (nodes) => (nodes && nodes.length ? nodes.reduce((a, b) => (b.order < a.order ? b : a)) : null)

// The wiring rule of JUDGE.md 5.2 as one function, the same for the static check and for every call at run time.
// stems: Map file stem -> file kind (which files are attached to which kind of part); externals: Set of the problem's outside services.
// Returns allow(fromName, toName, op) -> true, or a text saying why not:
//   op call/db/cache/publish/external: an arrow from a part running `fromName` to a part running `toName`, directly or through proxies only
//   op on:       `fromName` is the topic and `toName` the service: an arrow from the topic to the service
//   op schedule: `fromName` is the schedule file and `toName` the service it runs
// Several parts may run one file (two servers behind a load balancer): the call is allowed when any of them has the arrow.
const makeAllow = (layout, externals) => {
  const WANT = { call: 'service', db: 'schema', cache: 'cache', publish: 'topic', on: 'service', schedule: 'service' }
  const FROM_KIND = { on: 'topic', schedule: 'schedule' }
  const targetsOf = (name, op) => {
    if (op === 'external') return externals.has(name) ? layout.sinks : null
    const nodes = layout.byStem.get(name)
    return nodes && nodes.length && nodes[0].kind === WANT[op] ? nodes : null
  }
  return (from, to, op) => {
    // a service calling one of its own functions needs no arrow: it is the same file, the same part
    if (op === 'call' && from === to) return true
    const sources = layout.byStem.get(from)
    if (!sources || !sources.length) return `${from} is not a file on a part of the canvas`
    const wantFrom = FROM_KIND[op] || 'service'
    if (sources[0].kind !== wantFrom) return `${from} is not a ${wantFrom} file`
    const targets = targetsOf(to, op)
    if (!targets) return op === 'external' ? `${to} is not an outside service of this problem` : `${to} is not a ${WANT[op]} file on a part of the canvas`
    if (!targets.length) return `the canvas has no outside service to call`
    const ids = new Set(targets.map((n) => n.id))
    for (const s of sources) {
      for (const r of reach(layout, s.id, PROXY_ROLES, 'p')) if (ids.has(r)) return true
    }
    return 'no arrow'
  }
}

// Can a client part reach the parts running a file? (JUDGE.md 5.2: "a contract function must be reachable from its client")
const clientReaches = (layout, clientNode, stem) => {
  const targets = layout.byStem.get(stem)
  if (!targets) return false
  const reached = reach(layout, clientNode.id, FRONT_ROLES, 'f')
  return targets.some((t) => reached.has(t.id))
}

module.exports = { fileKindOf, ENGINE_KIND, topicMode, stemOf, folderOf, helpersOf, fileOf, buildLayout, makeAllow, clientReaches, firstOf, pathTo, engineParts }
