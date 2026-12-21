// model: the canvas document format 1 (API-DESIGN 3.3.1) and its validator (plain code, no database, no Mongoose)
const { isObject } = require('./rules')
const { MAX_CANVAS_BYTES, FILE_PATH_REGEX, APP_REGEX } = require('./Workspace')
const { fileKindOf } = require('../judge/core/parts')

// ids appear in parent and arrow references and in the stored text, so they are short, URL-safe and quote-free
const ID_REGEX = /^[A-Za-z0-9_-]{1,32}$/
// the caps keep one save bounded (a full canvas is about 20 KB) and the 3D scene fast to draw
const MAX_NODES = 200
const MAX_GROUPS = 50
const MAX_EDGES = 400
// whole numbers keep the document small and make grid snapping exact; the range keeps coordinates sane for the camera
const COORD_MAX = 10000
// a region inside a zone inside a network inside a subnet is the deepest real diagram; deeper only hides a loop or a mistake
const MAX_GROUP_DEPTH = 4
const NODE_LABEL_MAX = 60
// the HLD judge's Serves list on a code part (judge2/hld/load/designGraph.js): "METHOD /path" keys. The pattern is copied, not imported, so the old
// and the new judge stay uncoupled (21-JUDGE-REWRITE.md 8); test/canvas.test.js compares it with the judge's own schema so the two cannot drift apart.
const ENDPOINT_KEY_REGEX = /^(GET|POST|PUT|PATCH|DELETE) \/[A-Za-z0-9_./{}-]*$/
// the bounds keep one part's list small (a real problem has a handful of endpoints) so 200 nodes of them still fit the saved-size cap
const SERVES_MAX = 32
const SERVES_KEY_MAX = 120
const EDGE_LABEL_MAX = 40
// the group kinds the client can draw; anything else would reopen as an unstyled box
const GROUP_KINDS = ['region', 'zone', 'network', 'subnet', 'group']
// the camera limits keep a hand-edited or buggy save from storing a view the page cannot render
const DIST_MAX = 1000
const YAW_MAX = 360
const PITCH_MAX = 90

// allowed keys per object, so a typo or a field from a newer client is refused instead of silently stored
const TOP_KEYS = new Set(['v', 'nodes', 'groups', 'edges', 'view'])
// `file` and `app` are the judge's two fields on a part (JUDGE.md 9.1): which file holds a part's code, and which of the problem's clients a client part is
// `serves` is the HLD judge's field on a code part: the endpoints this server or function answers (22-HLD-JUDGE-PLAN.md section 3)
const NODE_KEYS = new Set(['id', 'component', 'pos', 'label', 'parent', 'props', 'file', 'app', 'serves'])
const GROUP_KEYS = new Set(['id', 'kind', 'label', 'pos', 'size', 'parent'])
const EDGE_KEYS = new Set(['from', 'to', 'label'])
const VIEW_KEYS = new Set(['target', 'dist', 'yaw', 'pitch'])

const isId = (v) => typeof v === 'string' && ID_REGEX.test(v)
const isWhole = (v, min, max) => Number.isInteger(v) && v >= min && v <= max
// two decimals are plenty for a camera and keep the text short
const round2 = (v) => Math.round(v * 100) / 100
const isFiniteIn = (v, min, max) => typeof v === 'number' && Number.isFinite(v) && v >= min && v <= max

// the first key outside the allowed set, as an error message, or null
const unknownKey = (obj, allowed, path) => {
  for (const key of Object.keys(obj)) {
    if (!allowed.has(key)) return `${path}.${key} is not a known field`
  }
  return null
}

// an optional text field: absent is fine, present must be a string within the limit
const labelError = (obj, max, path) => {
  if (obj.label === undefined) return null
  if (typeof obj.label !== 'string' || obj.label.length > max) return `${path}.label must be a string of at most ${max} characters`
  return null
}

// `[x, y, z]` or `[w, d]` as whole numbers in range; returns a copy so the stored text never aliases the request body
const wholeList = (v, length, min, max) => (Array.isArray(v) && v.length === length && v.every((n) => isWhole(n, min, max)) ? [...v] : null)

// a node's settings, checked against what its block declares (API-DESIGN 3.3.3); returns { error } or { props }
// the canonical copy is built from the block's declared list, not from the input, so its keys come out in the block's order whatever order
// the client wrote them, and a value equal to the default is dropped (the engine fills defaults back in), so the same design is always the same text
const checkProps = (input, spec, path) => {
  if (!isObject(input)) return { error: `${path} must be an object` }
  // WHY unknown keys are dropped and out-of-range numbers clamped, not refused: components.json changes over time (a setting is retired, a
  // range narrowed) while readers' saved canvases still hold the old values; refusing them would make an old canvas impossible to save
  // again, the same reason a component is retired and never removed; only a value of the wrong kind is a real error, since no change
  // to the file can explain it, so it is still refused (the cleaned copy is what gets stored, so the file's changes settle on the next save)
  const props = {}
  for (const def of spec.props) {
    if (!Object.hasOwn(input, def.key)) continue
    const v = input[def.key]
    const at = `${path}.${def.key}`
    let value
    if (def.kind === 'bool') {
      if (typeof v !== 'boolean') return { error: `${at} must be true or false` }
      value = v
    } else if (def.kind === 'int') {
      if (!Number.isInteger(v)) return { error: `${at} must be a whole number from ${def.min} to ${def.max}` }
      value = Math.min(def.max, Math.max(def.min, v))
    } else {
      // rounded, then clamped, so a stored value is always inside the range
      if (typeof v !== 'number' || !Number.isFinite(v)) return { error: `${at} must be a number from ${def.min} to ${def.max}` }
      value = Math.min(def.max, Math.max(def.min, round2(v)))
    }
    if (value !== def.default) props[def.key] = value
  }
  return { props }
}

// a Serves list: a bounded array of distinct endpoint keys; returns { error } or { serves } as a copy, in the order written
// WHY the order is kept and an empty list is valid: the page lists endpoints in the problem's order, and an empty list is a real answer ("this server
// serves nothing") that must not fall back to the page's starting list; WHY a repeat is refused: the judge refuses it too, so a save that passed here
// would fail at Run. The value is not echoed (client text of any length).
const checkServes = (v, path) => {
  if (!Array.isArray(v)) return { error: `${path} must be a list of endpoints like "GET /links/{code}"` }
  if (v.length > SERVES_MAX) return { error: `${path} must have at most ${SERVES_MAX} endpoints` }
  const seen = new Set()
  for (let i = 0; i < v.length; i++) {
    const k = v[i]
    if (typeof k !== 'string' || k.length > SERVES_KEY_MAX || !ENDPOINT_KEY_REGEX.test(k)) {
      return { error: `${path}[${i}] must be an endpoint like "GET /links/{code}" of at most ${SERVES_KEY_MAX} characters` }
    }
    if (seen.has(k)) return { error: `${path}[${i}] lists an endpoint twice` }
    seen.add(k)
  }
  return { serves: [...v] }
}

// one node; returns { error } or { node } with the keys in the fixed canonical order (id, component, pos, label, parent, props, file, app, serves)
// lookup (component id -> block spec) both says which components exist and holds the settings each one accepts
const checkNode = (n, i, lookup) => {
  const path = `canvas.nodes[${i}]`
  if (!isObject(n)) return { error: `${path} must be an object` }
  const unknown = unknownKey(n, NODE_KEYS, path)
  if (unknown) return { error: unknown }
  if (!isId(n.id)) return { error: `${path}.id must match ${ID_REGEX.source}` }
  // the value is not echoed: it is client text of any length
  const spec = typeof n.component === 'string' ? lookup.get(n.component) : undefined
  if (!spec) return { error: `${path}.component is not a known component` }
  const pos = wholeList(n.pos, 3, -COORD_MAX, COORD_MAX)
  if (!pos) return { error: `${path}.pos must be 3 whole numbers between -${COORD_MAX} and ${COORD_MAX}` }
  const label = labelError(n, NODE_LABEL_MAX, path)
  if (label) return { error: label }
  if (n.parent !== undefined && !isId(n.parent)) return { error: `${path}.parent must be a group id` }
  const node = { id: n.id, component: n.component, pos }
  if (n.label !== undefined) node.label = n.label
  if (n.parent !== undefined) node.parent = n.parent
  if (n.props !== undefined) {
    const r = checkProps(n.props, spec, `${path}.props`)
    if (r.error) return r
    // props is last in the key order, and left out when nothing differs from the defaults
    if (Object.keys(r.props).length > 0) node.props = r.props
  }
  // WHY these are strings checked here and not props: props hold numbers and booleans (API-DESIGN 3.3.3); a path or a client id is text
  // `file` only where a part has a file (the judge's table of file kinds is the one definition, judge/core/parts.js), `app` only on a client:
  // a field on any other part could never be used and would only mislead the next reader of the canvas
  if (n.file !== undefined) {
    if (typeof n.file !== 'string' || !FILE_PATH_REGEX.test(n.file)) return { error: `${path}.file must match ${FILE_PATH_REGEX.source}` }
    if (!fileKindOf(spec)) return { error: `${path}.file is only for compute, store, cache, topic and scheduler parts` }
    node.file = n.file
  }
  if (n.app !== undefined) {
    if (typeof n.app !== 'string' || !APP_REGEX.test(n.app)) return { error: `${path}.app must match ${APP_REGEX.source}` }
    if (spec.block !== 'client') return { error: `${path}.app is only for client parts` }
    node.app = n.app
  }
  // WHY only server and function: they are the two blocks whose code ends a request (the judge's `route: code`); a Serves list on any other part
  // could never be read and would only mislead; checked on the block, so a vendor service (aws.lambda) is judged as the block it fills
  if (n.serves !== undefined) {
    if (spec.block !== 'server' && spec.block !== 'function') return { error: `${path}.serves is only for server and function parts` }
    const r = checkServes(n.serves, `${path}.serves`)
    if (r.error) return r
    node.serves = r.serves
  }
  return { node }
}

// one group; same contract as checkNode
const checkGroup = (g, i) => {
  const path = `canvas.groups[${i}]`
  if (!isObject(g)) return { error: `${path} must be an object` }
  const unknown = unknownKey(g, GROUP_KEYS, path)
  if (unknown) return { error: unknown }
  if (!isId(g.id)) return { error: `${path}.id must match ${ID_REGEX.source}` }
  if (!GROUP_KINDS.includes(g.kind)) return { error: `${path}.kind must be one of ${GROUP_KINDS.join(', ')}` }
  const label = labelError(g, NODE_LABEL_MAX, path)
  if (label) return { error: label }
  const pos = wholeList(g.pos, 3, -COORD_MAX, COORD_MAX)
  if (!pos) return { error: `${path}.pos must be 3 whole numbers between -${COORD_MAX} and ${COORD_MAX}` }
  const size = wholeList(g.size, 2, 1, COORD_MAX)
  if (!size) return { error: `${path}.size must be 2 whole numbers between 1 and ${COORD_MAX}` }
  if (g.parent !== undefined && !isId(g.parent)) return { error: `${path}.parent must be a group id` }
  const group = { id: g.id, kind: g.kind }
  if (g.label !== undefined) group.label = g.label
  group.pos = pos
  group.size = size
  if (g.parent !== undefined) group.parent = g.parent
  return { group }
}

// one arrow; its endpoints are checked against the node ids by the caller, which knows them all
const checkEdge = (e, i) => {
  const path = `canvas.edges[${i}]`
  if (!isObject(e)) return { error: `${path} must be an object` }
  const unknown = unknownKey(e, EDGE_KEYS, path)
  if (unknown) return { error: unknown }
  if (!isId(e.from)) return { error: `${path}.from must be a node id` }
  if (!isId(e.to)) return { error: `${path}.to must be a node id` }
  const label = labelError(e, EDGE_LABEL_MAX, path)
  if (label) return { error: label }
  const edge = { from: e.from, to: e.to }
  if (e.label !== undefined) edge.label = e.label
  return { edge }
}

// the camera; all four fields are required when it is present, so a reopened canvas never has half a camera
const checkView = (v) => {
  const path = 'canvas.view'
  if (!isObject(v)) return { error: `${path} must be an object` }
  const unknown = unknownKey(v, VIEW_KEYS, path)
  if (unknown) return { error: unknown }
  if (!Array.isArray(v.target) || v.target.length !== 3 || !v.target.every((n) => isFiniteIn(n, -COORD_MAX, COORD_MAX))) {
    return { error: `${path}.target must be 3 numbers between -${COORD_MAX} and ${COORD_MAX}` }
  }
  // rounded before the range checks so a stored value is always one that passed them
  const dist = typeof v.dist === 'number' ? round2(v.dist) : NaN
  if (!(dist > 0 && dist <= DIST_MAX)) return { error: `${path}.dist must be a number above 0 and at most ${DIST_MAX}` }
  if (!isFiniteIn(v.yaw, -YAW_MAX, YAW_MAX)) return { error: `${path}.yaw must be a number between -${YAW_MAX} and ${YAW_MAX}` }
  if (!isFiniteIn(v.pitch, -PITCH_MAX, PITCH_MAX)) return { error: `${path}.pitch must be a number between -${PITCH_MAX} and ${PITCH_MAX}` }
  return { view: { target: v.target.map(round2), dist, yaw: round2(v.yaw), pitch: round2(v.pitch) } }
}

// checks a whole canvas in a few linear passes (each item is looked at a constant number of times) and builds the canonical copy that is stored:
// fixed key order, optional fields left out when absent, so the same drawing always becomes the same text
// lookup is the components lookup (services/componentStore.js), so a node can only use a component that exists, with settings its block declares
// returns { error } (always starting with the path of the problem) or { doc, text }; the caller sends text on, so nothing parses it again
// the server checks, never grades: a wrong design is accepted, only a document the page could not reopen is refused
const validateCanvas = (input, lookup) => {
  // clearing a canvas is DELETE on the workspace; accepting null here would let a buggy autosave wipe the drawing
  if (input === null) return { error: 'canvas must be an object, not null (to clear the canvas, use DELETE on the workspace)' }
  if (!isObject(input)) return { error: 'canvas must be an object' }
  const unknown = unknownKey(input, TOP_KEYS, 'canvas')
  if (unknown) return { error: unknown }
  // a new format is a new number and the server keeps accepting the old ones, so an unknown number is refused rather than guessed at
  if (input.v !== 1) return { error: 'canvas.v must be 1' }
  for (const [name, max] of [['nodes', MAX_NODES], ['groups', MAX_GROUPS], ['edges', MAX_EDGES]]) {
    if (!Array.isArray(input[name])) return { error: `canvas.${name} must be an array` }
    if (input[name].length > max) return { error: `canvas.${name} must have at most ${max} items` }
  }

  // one id space for nodes and groups, so a parent or an arrow can never name two things
  const used = new Set()
  const claim = (id, path) => (used.has(id) ? `${path}.id "${id}" is already used` : (used.add(id), null))

  const nodes = []
  for (let i = 0; i < input.nodes.length; i++) {
    const r = checkNode(input.nodes[i], i, lookup)
    if (r.error) return r
    const dup = claim(r.node.id, `canvas.nodes[${i}]`)
    if (dup) return { error: dup }
    nodes.push(r.node)
  }
  const groups = []
  const groupIds = new Set()
  const parentOf = new Map()
  for (let i = 0; i < input.groups.length; i++) {
    const r = checkGroup(input.groups[i], i)
    if (r.error) return r
    const dup = claim(r.group.id, `canvas.groups[${i}]`)
    if (dup) return { error: dup }
    groups.push(r.group)
    groupIds.add(r.group.id)
    parentOf.set(r.group.id, r.group.parent)
  }

  // references can point forward (a parent listed after its child), so they are checked once every id is known
  const nodeIds = new Set(nodes.map((n) => n.id))
  for (let i = 0; i < nodes.length; i++) {
    if (nodes[i].parent !== undefined && !groupIds.has(nodes[i].parent)) return { error: `canvas.nodes[${i}].parent must be the id of a group` }
  }
  for (let i = 0; i < groups.length; i++) {
    const g = groups[i]
    if (g.parent !== undefined && !groupIds.has(g.parent)) return { error: `canvas.groups[${i}].parent must be the id of another group` }
    // walking up at most MAX_GROUP_DEPTH steps settles both rules at once: a chain that is still going after that is either too deep or
    // a loop (a group that is its own ancestor never ends), and the walk is bounded, so the check stays linear
    let depth = 1
    for (let up = g.parent; up !== undefined; up = parentOf.get(up)) {
      depth += 1
      if (depth > MAX_GROUP_DEPTH) return { error: `canvas.groups[${i}].parent groups can nest at most ${MAX_GROUP_DEPTH} deep and never in a loop` }
    }
  }

  const edges = []
  const pairs = new Set()
  for (let i = 0; i < input.edges.length; i++) {
    const r = checkEdge(input.edges[i], i)
    if (r.error) return r
    const { from, to } = r.edge
    const path = `canvas.edges[${i}]`
    if (!nodeIds.has(from)) return { error: `${path}.from must be the id of a node` }
    if (!nodeIds.has(to)) return { error: `${path}.to must be the id of a node` }
    if (from === to) return { error: `${path} must join two different nodes` }
    // ids hold no ">", so the joined pair is unambiguous; an arrow is identified by its pair, and two-way traffic is two arrows
    const pair = `${from}>${to}`
    if (pairs.has(pair)) return { error: `${path} repeats the arrow from "${from}" to "${to}"` }
    pairs.add(pair)
    edges.push(r.edge)
  }

  const doc = { v: 1, nodes, groups, edges }
  if (input.view !== undefined) {
    const r = checkView(input.view)
    if (r.error) return r
    doc.view = r.view
  }

  // the size that is bounded is what gets stored, so it is measured on the canonical text, in bytes
  const text = JSON.stringify(doc)
  if (Buffer.byteLength(text) > MAX_CANVAS_BYTES) return { error: `canvas must be at most ${MAX_CANVAS_BYTES} bytes when saved` }
  return { doc, text }
}

module.exports = { validateCanvas, ENDPOINT_KEY_REGEX, SERVES_MAX, SERVES_KEY_MAX, ID_REGEX, MAX_NODES, MAX_GROUPS, MAX_EDGES, MAX_GROUP_DEPTH }
