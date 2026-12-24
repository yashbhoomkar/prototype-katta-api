// tests: the canvas validator (models/Canvas.js), a plain function with no database: one valid document, then one failing case per rule.
const { test } = require('node:test')
const assert = require('node:assert')
const { validateCanvas, MAX_NODES, MAX_GROUPS, MAX_EDGES, ENDPOINT_KEY_REGEX, SERVES_MAX, SERVES_KEY_MAX } = require('../models/Canvas')
const { MAX_CANVAS_BYTES } = require('../models/Workspace')
const { loadComponents } = require('../services/componentStore')
const path = require('path')
const fs = require('fs')

// the real components file is the fixture: the validator takes the resolved lookup (id -> block spec), and the props rules are only
// meaningful against the settings the shipped blocks really declare, so a changed block fails these tests too
const LOOKUP = loadComponents(path.join(__dirname, '..', '..', 'content', 'components.json')).lookup

// a fresh valid document each time, so a test can break one thing without touching the others
const valid = () => ({
  v: 1,
  nodes: [
    { id: 'n1', component: 'client', pos: [0, 0, 0] },
    { id: 'n2', component: 'cache', pos: [4, 0, -2], label: 'Session cache', parent: 'g1' },
  ],
  groups: [{ id: 'g1', kind: 'region', label: 'Mumbai', pos: [0, 0, 0], size: [20, 12] }],
  edges: [{ from: 'n1', to: 'n2', label: 'reads' }],
  view: { target: [0, 0, 0], dist: 30, yaw: 42, pitch: 32 },
})
// every case goes through the real validator with the real components, so a rule is tested the way the route uses it
const check = (doc) => validateCanvas(doc, LOOKUP)

// Intent: the error says where the problem is, so the page and the reader can find it
const refuses = (doc, pattern) => {
  const r = check(doc)
  assert.ok(r.error, `expected an error matching ${pattern}`)
  assert.strictEqual(r.doc, undefined)
  assert.match(r.error, pattern)
}

// Intent: the happy path returns both the canonical object and the exact text that is stored
test('a valid full document is accepted and returned as canonical text', () => {
  const r = check(valid())
  assert.strictEqual(r.error, undefined)
  assert.deepStrictEqual(r.doc, valid())
  assert.strictEqual(r.text, JSON.stringify(valid()))
})

// Intent: the smallest legal canvas must work, or a new reader's first autosave would fail; view is optional
test('empty arrays and no view are accepted, and the view is left out of the output', () => {
  const r = check({ v: 1, nodes: [], groups: [], edges: [] })
  assert.strictEqual(r.text, '{"v":1,"nodes":[],"groups":[],"edges":[]}')
})

// Intent: the same drawing must always become the same bytes, whatever order the client wrote its keys in
test('output has a fixed key order and omits optional fields that are absent', () => {
  const r = check({
    edges: [{ to: 'n2', from: 'n1' }],
    groups: [{ size: [2, 3], pos: [1, 1, 1], kind: 'zone', id: 'g1' }],
    nodes: [{ pos: [1, 2, 3], component: 'client', id: 'n1' }, { parent: 'g1', pos: [1, 2, 3], label: 'x', component: 'cache', id: 'n2' }],
    view: { pitch: 1, yaw: 2, dist: 3, target: [4, 5, 6] },
    v: 1,
  })
  assert.strictEqual(r.text, '{"v":1,"nodes":[{"id":"n1","component":"client","pos":[1,2,3]},{"id":"n2","component":"cache","pos":[1,2,3],"label":"x","parent":"g1"}],'
    + '"groups":[{"id":"g1","kind":"zone","pos":[1,1,1],"size":[2,3]}],"edges":[{"from":"n1","to":"n2"}],"view":{"target":[4,5,6],"dist":3,"yaw":2,"pitch":1}}')
})

// Intent: the camera is rounded to 2 decimals, and rounding must not turn a legal distance into 0
test('view numbers are rounded to 2 decimals', () => {
  const r = check({ ...valid(), view: { target: [1.234, -2.499, 0.001], dist: 12.3456, yaw: 10.006, pitch: 89.999 } })
  assert.deepStrictEqual(r.doc.view, { target: [1.23, -2.5, 0], dist: 12.35, yaw: 10.01, pitch: 90 })
  refuses({ ...valid(), view: { ...valid().view, dist: 0.004 } }, /^canvas\.view\.dist /)
})

// Intent: the top level must be a real object and refuse null with a pointer to the right way to clear
test('the document must be an object; null is refused and points to DELETE', () => {
  refuses(null, /^canvas must be an object, not null .*DELETE/)
  for (const bad of [undefined, 'text', 7, [], true]) refuses(bad, /^canvas must be an object/)
})

// Intent: a new format is a new number, so an unknown or missing one is refused rather than guessed
test('v must be 1', () => {
  for (const v of [undefined, 0, 2, '1', null]) refuses({ ...valid(), v }, /^canvas\.v must be 1/)
})

// Intent: a typo or a field from a newer client must not be stored silently, at any level
test('unknown keys are refused at every level, naming the path', () => {
  refuses({ ...valid(), extra: 1 }, /^canvas\.extra /)
  const node = valid(); node.nodes[1].colour = 'red'
  refuses(node, /^canvas\.nodes\[1\]\.colour /)
  const group = valid(); group.groups[0].colour = 'red'
  refuses(group, /^canvas\.groups\[0\]\.colour /)
  const edge = valid(); edge.edges[0].weight = 1
  refuses(edge, /^canvas\.edges\[0\]\.weight /)
  const view = valid(); view.view.fov = 60
  refuses(view, /^canvas\.view\.fov /)
  // a JSON key named __proto__ is an own property, so it is caught like any other
  refuses(JSON.parse('{"v":1,"nodes":[],"groups":[],"edges":[],"__proto__":{}}'), /^canvas\.__proto__ /)
})

// Intent: the three lists are required, so a client cannot save a document that the page has to special-case
test('nodes, groups and edges are required arrays', () => {
  for (const name of ['nodes', 'groups', 'edges']) {
    const missing = valid(); delete missing[name]
    refuses(missing, new RegExp(`^canvas\\.${name} must be an array`))
    refuses({ ...valid(), [name]: {} }, new RegExp(`^canvas\\.${name} must be an array`))
  }
})

// Intent: the caps are inclusive, one past each is refused, and the message names the list and the limit
test('200 nodes, 50 groups and 400 edges are accepted; one more of each is refused', () => {
  const node = (i) => ({ id: `n${i}`, component: 'client', pos: [0, 0, 0] })
  const group = (i) => ({ id: `g${i}`, kind: 'group', pos: [0, 0, 0], size: [1, 1] })
  const nodes = (n) => Array.from({ length: n }, (_, i) => node(i))
  const groups = (n) => Array.from({ length: n }, (_, i) => group(i))
  // 400 distinct pairs from 200 nodes: each node to the next two
  const edges = (n) => Array.from({ length: n }, (_, i) => ({ from: `n${i % 200}`, to: `n${(i % 200 + 1 + Math.floor(i / 200)) % 200}` }))
  assert.strictEqual(MAX_NODES, 200)
  assert.strictEqual(MAX_GROUPS, 50)
  assert.strictEqual(MAX_EDGES, 400)
  const full = check({ v: 1, nodes: nodes(200), groups: groups(50), edges: edges(400) })
  assert.strictEqual(full.error, undefined)
  refuses({ v: 1, nodes: nodes(201), groups: [], edges: [] }, /^canvas\.nodes must have at most 200 items/)
  refuses({ v: 1, nodes: [], groups: groups(51), edges: [] }, /^canvas\.groups must have at most 50 items/)
  refuses({ v: 1, nodes: nodes(200), groups: [], edges: edges(401) }, /^canvas\.edges must have at most 400 items/)
})

// Intent: ids appear in references and in the stored text, so they are short and quote-free
test('ids must match the pattern', () => {
  for (const id of ['', 'a b', 'a'.repeat(33), 'a"b', 'ä', 5, null, undefined]) {
    const nodeDoc = valid(); nodeDoc.nodes[0].id = id
    refuses(nodeDoc, /^canvas\.nodes\[0\]\.id must match \^\[A-Za-z0-9_-\]\{1,32\}\$/)
    const groupDoc = valid(); groupDoc.groups[0].id = id
    refuses(groupDoc, /^canvas\.groups\[0\]\.id must match/)
  }
  const ok = valid(); ok.nodes[0].id = 'A_b-9'.padEnd(32, 'z')
  ok.edges = []
  assert.strictEqual(check(ok).error, undefined)
})

// Intent: parents and arrows must never be ambiguous, so one id space covers nodes and groups
test('ids are unique across nodes and groups together', () => {
  const twoNodes = valid(); twoNodes.nodes[1].id = 'n1'
  refuses(twoNodes, /^canvas\.nodes\[1\]\.id "n1" is already used/)
  const twoGroups = valid(); twoGroups.groups.push({ ...twoGroups.groups[0] })
  refuses(twoGroups, /^canvas\.groups\[1\]\.id "g1" is already used/)
  const shared = valid(); shared.groups[0].id = 'n1'; shared.nodes[1].parent = 'n1'
  refuses(shared, /^canvas\.groups\[0\]\.id "n1" is already used/)
})

// Intent: a node can only use a part the sidebar offers (a retired one still counts, because the Set holds every id)
test('a node component must be in the components list', () => {
  const doc = valid(); doc.nodes[0].component = 'quantum-database'
  refuses(doc, /^canvas\.nodes\[0\]\.component is not a known component/)
  for (const component of [undefined, 5, null]) {
    const bad = valid(); bad.nodes[0].component = component
    refuses(bad, /^canvas\.nodes\[0\]\.component /)
  }
  const service = valid(); service.nodes[0].component = 'aws.elasticache'
  assert.strictEqual(check(service).error, undefined)
})

// Intent: whole numbers keep the document small and make grid snapping exact
test('pos must be 3 whole numbers within range, for nodes and groups', () => {
  for (const pos of [[0, 0], [0, 0, 0, 0], [0.5, 0, 0], ['1', 0, 0], [10001, 0, 0], [0, -10001, 0], [0, 0, null], 'x', undefined, [1e999, 0, 0]]) {
    const n = valid(); n.nodes[1].pos = pos
    refuses(n, /^canvas\.nodes\[1\]\.pos must be 3 whole numbers/)
    const g = valid(); g.groups[0].pos = pos
    refuses(g, /^canvas\.groups\[0\]\.pos must be 3 whole numbers/)
  }
  const edge = valid(); edge.nodes[0].pos = [10000, -10000, 10000]
  assert.strictEqual(check(edge).error, undefined)
})

// Intent: a group needs a real, drawable footprint
test('group size must be 2 whole numbers from 1 to 10,000', () => {
  for (const size of [[0, 5], [5, 0], [1.5, 2], [10001, 2], [1, 2, 3], [1], 'x', undefined]) {
    const g = valid(); g.groups[0].size = size
    refuses(g, /^canvas\.groups\[0\]\.size must be 2 whole numbers/)
  }
})

// Intent: only the kinds the client can draw are stored
test('group kind must be one of the known kinds', () => {
  for (const kind of ['planet', undefined, 5]) {
    const g = valid(); g.groups[0].kind = kind
    refuses(g, /^canvas\.groups\[0\]\.kind must be one of region, zone, network, subnet, group/)
  }
  for (const kind of ['region', 'zone', 'network', 'subnet', 'group']) {
    const g = valid(); g.groups[0].kind = kind
    assert.strictEqual(check(g).error, undefined)
  }
})

// Intent: labels are shown on the canvas, so they are short strings; a limit is inclusive
test('label limits: 60 characters on nodes and groups, 40 on edges, strings only', () => {
  const ok = valid(); ok.nodes[0].label = 'x'.repeat(60); ok.groups[0].label = 'y'.repeat(60); ok.edges[0].label = 'z'.repeat(40)
  assert.strictEqual(check(ok).error, undefined)
  const n = valid(); n.nodes[0].label = 'x'.repeat(61)
  refuses(n, /^canvas\.nodes\[0\]\.label must be a string of at most 60 characters/)
  const g = valid(); g.groups[0].label = 'y'.repeat(61)
  refuses(g, /^canvas\.groups\[0\]\.label must be a string of at most 60 characters/)
  const e = valid(); e.edges[0].label = 'z'.repeat(41)
  refuses(e, /^canvas\.edges\[0\]\.label must be a string of at most 40 characters/)
  const notText = valid(); notText.nodes[0].label = 5
  refuses(notText, /^canvas\.nodes\[0\]\.label /)
  const nullLabel = valid(); nullLabel.edges[0].label = null
  refuses(nullLabel, /^canvas\.edges\[0\]\.label /)
})

// Intent: a node can only sit inside a group, so a parent that is a node or does not exist is refused
test('a node parent must be an existing group id', () => {
  const missing = valid(); missing.nodes[1].parent = 'nope'
  refuses(missing, /^canvas\.nodes\[1\]\.parent must be the id of a group/)
  const aNode = valid(); aNode.nodes[1].parent = 'n1'
  refuses(aNode, /^canvas\.nodes\[1\]\.parent must be the id of a group/)
  const badShape = valid(); badShape.nodes[1].parent = 5
  refuses(badShape, /^canvas\.nodes\[1\]\.parent /)
  // a group listed after the node that uses it is fine
  const forward = valid(); forward.nodes[0].parent = 'g1'
  assert.strictEqual(check(forward).error, undefined)
})

// Intent: groups nest, but only inside other groups
test('a group parent must be another existing group', () => {
  const missing = valid(); missing.groups[0].parent = 'nope'
  refuses(missing, /^canvas\.groups\[0\]\.parent must be the id of another group/)
  const aNode = valid(); aNode.groups[0].parent = 'n1'
  refuses(aNode, /^canvas\.groups\[0\]\.parent must be the id of another group/)
})

// a chain of groups g1 <- g2 <- ... (each the parent of the next), as a list ready for a document
const chain = (length) => Array.from({ length }, (_, i) => ({ id: `g${i + 1}`, kind: 'group', pos: [0, 0, 0], size: [1, 1], ...(i > 0 && { parent: `g${i}` }) }))

// Intent: four levels is the deepest real diagram, a fifth is refused, wherever in the list it sits
test('groups nest at most 4 deep: 4 is accepted, 5 is refused', () => {
  assert.strictEqual(check({ v: 1, nodes: [], groups: chain(4), edges: [] }).error, undefined)
  refuses({ v: 1, nodes: [], groups: chain(5), edges: [] }, /^canvas\.groups\[4\]\.parent groups can nest at most 4 deep and never in a loop/)
  // the deepest group listed first must be caught too
  refuses({ v: 1, nodes: [], groups: chain(5).reverse(), edges: [] }, /^canvas\.groups\[0\]\.parent groups can nest at most 4 deep/)
})

// Intent: a group inside itself would make the page loop forever, so loops of any length are refused
test('a group cycle is refused, including a group that is its own parent', () => {
  const self = chain(1); self[0].parent = 'g1'
  refuses({ v: 1, nodes: [], groups: self, edges: [] }, /^canvas\.groups\[0\]\.parent .*never in a loop/)
  const two = chain(2); two[0].parent = 'g2'
  refuses({ v: 1, nodes: [], groups: two, edges: [] }, /never in a loop/)
  const three = chain(3); three[0].parent = 'g3'
  refuses({ v: 1, nodes: [], groups: three, edges: [] }, /never in a loop/)
})

// Intent: arrows must point at real nodes, never at a group or at nothing
test('edge endpoints must be existing node ids', () => {
  const from = valid(); from.edges[0].from = 'nope'
  refuses(from, /^canvas\.edges\[0\]\.from must be the id of a node/)
  const to = valid(); to.edges[0].to = 'g1'
  refuses(to, /^canvas\.edges\[0\]\.to must be the id of a node/)
  const shape = valid(); shape.edges[0].from = 5
  refuses(shape, /^canvas\.edges\[0\]\.from /)
})

// Intent: an arrow from a node to itself is meaningless on the canvas
test('an edge may not join a node to itself', () => {
  const doc = valid(); doc.edges[0] = { from: 'n1', to: 'n1' }
  refuses(doc, /^canvas\.edges\[0\] must join two different nodes/)
})

// Intent: an arrow is identified by its from-to pair, so a repeat is refused, but the reverse pair is a different arrow (two-way traffic)
test('a repeated from-to pair is refused, the reverse pair is not', () => {
  const dup = valid(); dup.edges.push({ from: 'n1', to: 'n2', label: 'again' })
  refuses(dup, /^canvas\.edges\[1\] repeats the arrow from "n1" to "n2"/)
  const reverse = valid(); reverse.edges.push({ from: 'n2', to: 'n1' })
  assert.strictEqual(check(reverse).error, undefined)
})

// Intent: the camera must be fully specified and within range, or the page cannot place it
test('view fields are required and range-checked', () => {
  const base = valid().view
  const cases = {
    target: [[0, 0], [0, 0, 'x'], [10001, 0, 0], [0, 0, 1e999], 'x', null],
    dist: [0, -1, 1000.5, 'far', null, undefined],
    yaw: [361, -361, 'x', undefined],
    pitch: [91, -91, 'x', undefined],
  }
  for (const [field, values] of Object.entries(cases)) {
    for (const value of values) {
      const doc = valid(); doc.view = { ...base, [field]: value }
      refuses(doc, new RegExp(`^canvas\\.view\\.${field} `))
    }
  }
  refuses({ ...valid(), view: null }, /^canvas\.view must be an object/)
  const edge = valid(); edge.view = { target: [-10000, 10000, 0], dist: 1000, yaw: -360, pitch: 90 }
  assert.strictEqual(check(edge).error, undefined)
})

// Intent: `file` and `app` (JUDGE.md 9.1) must survive a save, in the canonical key order after props, so the judge reads the same document the page drew
test('node file and app round-trip, in canonical order after props', () => {
  const doc = {
    v: 1,
    nodes: [
      { app: 'customer_app', pos: [0, 0, 0], component: 'client', id: 'app' },
      { file: 'order_service.py', props: { maxInstances: 20 }, label: 'Orders', pos: [2, 0, 0], component: 'server', id: 'api' },
      { file: 'orders_db.py', pos: [4, 0, 0], component: 'sql-database', id: 'db' },
      { file: 'menu_cache.py', pos: [6, 0, 0], component: 'cache', id: 'mc' },
      { file: 'order_events.py', pos: [8, 0, 0], component: 'queue', id: 'q' },
      { file: 'expire.py', pos: [10, 0, 0], component: 'scheduler', id: 'sch' },
    ],
    groups: [],
    edges: [],
  }
  const r = check(doc)
  assert.strictEqual(r.error, undefined)
  assert.deepStrictEqual(Object.keys(r.doc.nodes[0]), ['id', 'component', 'pos', 'app'])
  assert.deepStrictEqual(Object.keys(r.doc.nodes[1]), ['id', 'component', 'pos', 'label', 'props', 'file'])
  assert.ok(r.text.includes('"props":{"maxInstances":20},"file":"order_service.py"}'), r.text)
  // the saved text is a fixed point: checking it again changes nothing
  assert.strictEqual(check(JSON.parse(r.text)).text, r.text)
  // two parts may name one file (a service on two servers), and a canvas with neither field is unchanged
  assert.strictEqual(check({ ...doc, nodes: [{ ...doc.nodes[1] }, { ...doc.nodes[1], id: 'api2' }] }).error, undefined)
  assert.strictEqual(check(valid()).text, JSON.stringify(valid()))
})

// Intent: a part may be a folder (JUDGE.md 3.4): its `file` is the entry file `folder/name.py`, kept as written, at the longest the rule allows
test('node file may be one folder and one file name, and nothing deeper', () => {
  const longest = `${'a'.repeat(41)}/${'b'.repeat(41)}.py`
  const doc = { v: 1, nodes: [{ id: 'api', component: 'server', pos: [0, 0, 0], file: 'link_server/routes.py' }, { id: 'db', component: 'sql-database', pos: [2, 0, 0], file: longest }], groups: [], edges: [] }
  const r = check(doc)
  assert.strictEqual(r.error, undefined)
  assert.deepStrictEqual(r.doc.nodes.map((n) => n.file), ['link_server/routes.py', longest])
  assert.strictEqual(check(JSON.parse(r.text)).text, r.text)
})

// Intent: a bad path or client id, or a field on a part that cannot use it, must be refused by path, not stored for the judge to trip over
test('node file and app are refused when badly formed or on the wrong kind of part', () => {
  const node = (extra, component = 'server') => ({ ...valid(), nodes: [{ id: 'x', component, pos: [0, 0, 0], ...extra }], groups: [], edges: [] })
  for (const file of ['Api.py', 'a/b/c.py', '../a.py', 'a/../b.py', '/a.py', 'a//b.py', 'A/b.py', 'a/B.py', 'a/.py', '/b.py', 'a/b.txt', '1a/b.py', 'a'.repeat(42) + '/b.py', 'a/' + 'b'.repeat(42) + '.py', 'a.txt', '1a.py', '.py', 'a'.repeat(42) + '.py', 5, null, '']) refuses(node({ file }), /^canvas\.nodes\[0\]\.file /)
  for (const app of ['Bad', '1x', 'a'.repeat(33), 'with space', 5, null]) refuses(node({ app }, 'client'), /^canvas\.nodes\[0\]\.app /)
  // a file belongs to a part that has code, and an app only to a client
  refuses(node({ file: 'a.py' }, 'client'), /^canvas\.nodes\[0\]\.file /)
  refuses(node({ file: 'a.py' }, 'load-balancer'), /^canvas\.nodes\[0\]\.file /)
  refuses(node({ app: 'customer_app' }, 'server'), /^canvas\.nodes\[0\]\.app /)
  // unknown node fields are still refused, so adding two fields did not open the door to others
  refuses(node({ files: 'a.py' }), /^canvas\.nodes\[0\]\.files /)
})

// Intent: the stored size is what is bounded (63 KB leaves room for the request wrapper under keepalive's 64 KB body cap), so a document that is legal piece by piece but too big is refused
test('a canonical document over 63 KB is refused, and one just under it is accepted', () => {
  const id = (prefix, i) => `${prefix}${i}`.padEnd(32, 'x')
  const groups = Array.from({ length: 50 }, (_, i) => ({ id: id('g', i), kind: 'group', label: 'l'.repeat(60), pos: [-10000, -10000, -10000], size: [10000, 10000] }))
  const nodes = Array.from({ length: 200 }, (_, i) => ({ id: id('n', i), component: 'client', pos: [-10000, -10000, -10000], label: 'l'.repeat(60), parent: groups[0].id }))
  const edges = Array.from({ length: 400 }, (_, i) => ({ from: nodes[i % 200].id, to: nodes[(i % 200 + 1 + Math.floor(i / 200)) % 200].id, label: 'e'.repeat(40) }))
  const big = { v: 1, nodes, groups, edges }
  assert.ok(Buffer.byteLength(JSON.stringify(big)) > MAX_CANVAS_BYTES, 'the fixture must be over the limit')
  refuses(big, new RegExp(`^canvas must be at most ${MAX_CANVAS_BYTES} bytes when saved`))
  assert.strictEqual(MAX_CANVAS_BYTES, 63 * 1024)
  // dropping edges until it fits proves the limit is on the size, not on the counts
  let fits = null
  for (let n = 400; n >= 0 && !fits; n -= 10) {
    const r = check({ ...big, edges: edges.slice(0, n) })
    if (!r.error) fits = r
  }
  assert.ok(fits)
  assert.ok(Buffer.byteLength(fits.text) <= MAX_CANVAS_BYTES)
  assert.ok(Buffer.byteLength(fits.text) > MAX_CANVAS_BYTES - 2000, 'and it is close to the limit')
  // the point of the 1 KiB headroom: even the largest accepted canvas, wrapped as the client sends it, fits keepalive's 64 KiB body cap
  assert.ok(Buffer.byteLength(JSON.stringify({ canvas: fits.doc, version: 123456 })) <= 64 * 1024)
})

// Intent: the check must stay linear (a full canvas validates in well under a frame), since it runs on every autosave
test('a full canvas validates quickly', () => {
  const nodes = Array.from({ length: 200 }, (_, i) => ({ id: `n${i}`, component: 'client', pos: [i, 0, 0] }))
  const edges = Array.from({ length: 400 }, (_, i) => ({ from: `n${i % 200}`, to: `n${(i % 200 + 1 + Math.floor(i / 200)) % 200}` }))
  const doc = { v: 1, nodes, groups: [], edges }
  const start = process.hrtime.bigint()
  for (let i = 0; i < 100; i++) check(doc)
  const ms = Number(process.hrtime.bigint() - start) / 1e6 / 100
  assert.ok(ms < 10, `took ${ms} ms per validation`)
})

// a canvas with one node of the given component and props, for the settings tests below
const withProps = (component, props, extra = {}) => ({ v: 1, nodes: [{ id: 'a', component, pos: [0, 0, 0] }, { id: 'n', component, pos: [1, 0, 0], props, ...extra }], groups: [], edges: [] })

// Intent: a node's settings are stored, in the order its block declares, and a service uses its block's settings
test('props are accepted for a block and for a service that fills it', () => {
  const r = check(withProps('sql-database', { replicas: 2, shards: 4 }))
  assert.strictEqual(r.error, undefined)
  // declared order is shards, replicas, readFromReplicas, whatever order the client wrote
  assert.strictEqual(JSON.stringify(r.doc.nodes[1].props), '{"shards":4,"replicas":2}')
  assert.strictEqual(check(withProps('aws.elasticache', { nodes: 3 })).error, undefined)
})

// Intent: the stored text stays small and the same design is always the same text, so defaults are dropped and an empty props disappears
test('values equal to the default are dropped, and props is left out when nothing is left', () => {
  const r = check(withProps('server', { instances: 2, autoscale: false, maxInstances: 20 }))
  assert.deepStrictEqual(r.doc.nodes[1].props, { maxInstances: 20 })
  const none = check(withProps('server', { instances: 2 }))
  assert.strictEqual('props' in none.doc.nodes[1], false)
  const empty = check(withProps('server', {}))
  assert.strictEqual('props' in empty.doc.nodes[1], false)
  // a block with no settings accepts an empty object
  assert.strictEqual(check(withProps('queue', {})).error, undefined)
})

// Intent: props is the last key of a node, after id, component, pos, label and parent
test('props comes last in a node', () => {
  const r = check({ v: 1, nodes: [{ props: { instances: 3 }, parent: 'g', label: 'x', pos: [1, 2, 3], component: 'server', id: 'n1' }], groups: [{ id: 'g', kind: 'group', pos: [0, 0, 0], size: [1, 1] }], edges: [] })
  assert.deepStrictEqual(Object.keys(r.doc.nodes[0]), ['id', 'component', 'pos', 'label', 'parent', 'props'])
})

// Intent: old canvases must keep saving after components.json changes, so a setting the block no longer declares is dropped, not refused
test('an unknown setting is dropped from the stored copy', () => {
  const r = check(withProps('server', { colour: 'red', instances: 3 }))
  assert.strictEqual(r.error, undefined)
  assert.deepStrictEqual(r.doc.nodes[1].props, { instances: 3 })
  // a block with no settings, a service given another block's setting, and names from Object.prototype are all just dropped keys
  assert.strictEqual('props' in check(withProps('queue', { instances: 2 })).doc.nodes[1], false)
  assert.strictEqual('props' in check(withProps('aws.elasticache', { shards: 2 })).doc.nodes[1], false)
  assert.strictEqual('props' in check(withProps('server', JSON.parse('{"constructor":1,"__proto__":1}'))).doc.nodes[1], false)
  // only unknown keys: props is left out entirely
  assert.strictEqual(check(withProps('server', { colour: 'red' })).text.includes('props'), false)
})

// Intent: the kind of each setting is enforced exactly, so the engine never sees "2" for a count or 1 for a switch
test('settings must have the right kind', () => {
  refuses(withProps('server', { instances: 2.5 }), /^canvas\.nodes\[1\]\.props\.instances must be a whole number from 1 to 5000/)
  refuses(withProps('server', { instances: Infinity }), /props\.instances must be a whole number/)
  refuses(withProps('server', { instances: '2' }), /props\.instances must be a whole number/)
  refuses(withProps('server', { instances: null }), /props\.instances must be a whole number/)
  refuses(withProps('server', { autoscale: 1 }), /^canvas\.nodes\[1\]\.props\.autoscale must be true or false/)
  refuses(withProps('cdn', { hitRatio: '0.5' }), /props\.hitRatio must be a number from 0 to 0.99/)
  refuses(withProps('cdn', { hitRatio: Infinity }), /props\.hitRatio must be a number/)
  refuses(withProps('cdn', { hitRatio: null }), /props\.hitRatio must be a number/)
  refuses(withProps('server', []), /^canvas\.nodes\[1\]\.props must be an object/)
  refuses(withProps('server', null), /^canvas\.nodes\[1\]\.props must be an object/)
})

// Intent: a value outside the block's range is clamped to it (ends included), so a range narrowed later never locks out an old canvas; ints stay whole
test('settings out of range are clamped, ends included', () => {
  const props = (component, p) => check(withProps(component, p)).doc.nodes[1].props
  assert.deepStrictEqual(props('sql-database', { replicas: 21 }), { replicas: 20 })
  assert.strictEqual(check(withProps('sql-database', { replicas: -1 })).doc.nodes[1].props, undefined)
  assert.deepStrictEqual(props('sql-database', { replicas: 20 }), { replicas: 20 })
  // 800 with a maximum of 500 is stored as 500
  assert.deepStrictEqual(props('client', { rps: 5000000 }), { rps: 1000000 })
  assert.deepStrictEqual(props('client', { rps: 0 }), { rps: 1 })
  assert.deepStrictEqual(props('cdn', { hitRatio: 1 }), { hitRatio: 0.99 })
  assert.deepStrictEqual(props('cdn', { hitRatio: -3 }), { hitRatio: 0 })
  assert.deepStrictEqual(props('server', { instances: 1e30 }), { instances: 5000 })
  // clamped to the default, a value is dropped like any default
  assert.strictEqual(check(withProps('cdn', { hitRatio: 0.8 })).doc.nodes[1].props, undefined)
  // a stale maximum from an older file, simulated with a trimmed copy of the block
  const narrowed = new Map(LOOKUP)
  const server = LOOKUP.get('server')
  narrowed.set('server', { ...server, props: server.props.map((p) => (p.key === 'instances' ? { ...p, max: 500 } : p)) })
  const r = validateCanvas(withProps('server', { instances: 800 }), narrowed)
  assert.deepStrictEqual(r.doc.nodes[1].props, { instances: 500 })
})

// Intent: a number setting is rounded to 2 decimals like the camera, before the range check, so what is stored is what passed it
test('number settings are rounded to 2 decimals', () => {
  assert.deepStrictEqual(check(withProps('cdn', { hitRatio: 0.123456 })).doc.nodes[1].props, { hitRatio: 0.12 })
  // 0.801 rounds to the default 0.8 and so is dropped
  assert.strictEqual('props' in check(withProps('cdn', { hitRatio: 0.801 })).doc.nodes[1], false)
  // 0.995 rounds up to 1, which is over the 0.99 maximum, so it is clamped
  assert.deepStrictEqual(check(withProps('cdn', { hitRatio: 0.995 })).doc.nodes[1].props, { hitRatio: 0.99 })
})

// ---- gap 1 of issue #145: a Serves list on a server or function part ----

// a canvas with one node of the given component and a `serves` value, for the Serves tests below
const withServes = (component, serves) => ({ v: 1, nodes: [{ id: 'n', component, pos: [0, 0, 0], serves }], groups: [], edges: [] })

// Intent: the reader's Serves list survives a save (the HLD judge reads it from the saved canvas), in the order written, on a block and on a vendor service that fills it
test('serves is accepted on a server or function, also through a vendor service, and keeps its order', () => {
  const list = ['POST /links', 'GET /links/{code}']
  for (const component of ['server', 'function', 'aws.ec2', 'aws.lambda']) {
    const r = check(withServes(component, list))
    assert.strictEqual(r.error, undefined, component)
    assert.deepStrictEqual(r.doc.nodes[0].serves, list, component)
  }
  // the saved text is a fixed point, and the stored list is a copy (never the request's own array)
  const doc = withServes('server', list)
  const r = check(doc)
  assert.notStrictEqual(r.doc.nodes[0].serves, doc.nodes[0].serves)
  assert.strictEqual(check(JSON.parse(r.text)).text, r.text)
})

// Intent: an empty list is a real answer ("serves nothing") and must be stored, or the page would fall back to its starting list and the reader's unticking would be lost
test('an empty serves list is kept', () => {
  assert.deepStrictEqual(check(withServes('server', [])).doc.nodes[0].serves, [])
})

// Intent: serves comes last in a node, after file and app, so the canonical text is one text whatever order the client wrote the keys in
test('serves comes last in a node', () => {
  const r = check({ v: 1, nodes: [{ serves: ['GET /a'], file: 'api.py', props: { instances: 3 }, label: 'x', pos: [1, 2, 3], component: 'server', id: 'n1' }], groups: [], edges: [] })
  assert.strictEqual(r.error, undefined)
  assert.deepStrictEqual(Object.keys(r.doc.nodes[0]), ['id', 'component', 'pos', 'label', 'props', 'file', 'serves'])
})

// Intent: only the two blocks whose code ends a request have a Serves list; on any other part it could never be read and would mislead the next reader of the canvas
test('serves is refused on every part that is not a server or function', () => {
  for (const component of ['client', 'cache', 'sql-database', 'load-balancer', 'worker', 'aws.rds', 'aws.cloudfront']) {
    refuses(withServes(component, ['GET /a']), /^canvas\.nodes\[0\]\.serves is only for server and function parts/)
  }
})

// Intent: anything that is not a clean list of distinct endpoint keys in the judge's form is refused with a message that names the entry, because the judge would refuse it at Run
test('serves refuses a wrong shape, a bad key, a repeat and an oversize list', () => {
  refuses(withServes('server', 'GET /a'), /^canvas\.nodes\[0\]\.serves must be a list of endpoints/)
  refuses(withServes('server', { 'GET /a': true }), /^canvas\.nodes\[0\]\.serves must be a list/)
  refuses(withServes('server', null), /^canvas\.nodes\[0\]\.serves must be a list/)
  for (const bad of [5, null, '', 'GET', 'GET /a b', 'FETCH /a', 'get /a', 'GET a', ' GET /a', 'GET /a\n', 'GET /<script>']) {
    refuses(withServes('server', ['GET /ok', bad]), /^canvas\.nodes\[0\]\.serves\[1\] must be an endpoint like "GET \/links\/\{code\}"/)
  }
  refuses(withServes('server', ['GET /a', 'GET /a']), /^canvas\.nodes\[0\]\.serves\[1\] lists an endpoint twice/)
  const many = Array.from({ length: SERVES_MAX + 1 }, (_, i) => `GET /e${i}`)
  refuses(withServes('server', many), new RegExp(`^canvas\\.nodes\\[0\\]\\.serves must have at most ${SERVES_MAX} endpoints`))
  assert.strictEqual(check(withServes('server', many.slice(1))).error, undefined, 'exactly the maximum is fine')
  const long = `GET /${'a'.repeat(SERVES_KEY_MAX)}`
  refuses(withServes('server', [long]), /^canvas\.nodes\[0\]\.serves\[0\] must be an endpoint/)
  assert.strictEqual(check(withServes('server', [long.slice(0, SERVES_KEY_MAX)])).error, undefined, 'exactly the maximum length is fine')
  // the offending value is client text and is not echoed back
  assert.ok(!check(withServes('server', ['GET /ok', 'ZZZ-secret-marker'])).error.includes('ZZZ-secret-marker'))
})

// Intent: the pattern is a copy of the judge's (the two judges import nothing from each other), so it is compared with the judge's own schema; a change there fails here, not in a reader's Run
test('the serves key pattern is the HLD judge\'s own', () => {
  const schema = JSON.parse(fs.readFileSync(path.join(__dirname, '..', 'judge2', 'hld', 'schema', 'design.schema.json'), 'utf8'))
  const pattern = JSON.stringify(schema).match(/"pattern":"(\^\(GET\|POST[^"]*)"/)[1].replace(/\\\\/g, '\\')
  assert.strictEqual(ENDPOINT_KEY_REGEX.source.replace(/\\\//g, '/'), pattern.replace(/\\\//g, '/'))
})

// ---- gap 2 of issue #145: the sizes the correct drawings use can be set on the canvas ----

// Intent: a reader can set the number of load-balancer nodes and of CDN or function copies; each setting keeps what the judge reads (1 to 5000, default 1) and passes
// through a vendor service of the block, so aws.cloudfront and aws.lambda have it too
test('load-balancer nodes and cdn / function copies are settings, kept on a block and on its vendor services', () => {
  const props = (component, p) => check(withProps(component, p)).doc.nodes[1].props
  for (const [block, key, vendor] of [['load-balancer', 'nodes', 'aws.application-load-balancer'], ['cdn', 'copies', 'aws.cloudfront'], ['function', 'copies', 'aws.lambda']]) {
    for (const component of [block, vendor]) {
      assert.deepStrictEqual(LOOKUP.get(component).props.find((p) => p.key === key), { key, title: key === 'nodes' ? 'Nodes' : 'Copies', kind: 'int', min: 1, max: 5000, default: 1, unit: key }, component)
      assert.deepStrictEqual(props(component, { [key]: 3 }), { [key]: 3 }, component)
      // the default is dropped and a value over the range is clamped, like every other setting
      assert.strictEqual(check(withProps(component, { [key]: 1 })).doc.nodes[1].props, undefined, component)
      assert.deepStrictEqual(props(component, { [key]: 9000 }), { [key]: 5000 }, component)
      refuses(withProps(component, { [key]: 2.5 }), new RegExp(`props\\.${key} must be a whole number from 1 to 5000`))
    }
  }
  // the CDN keeps its older setting beside the new one
  assert.deepStrictEqual(props('cdn', { hitRatio: 0.5, copies: 2 }), { hitRatio: 0.5, copies: 2 })
})

// Intent: every size a calibration drawing uses is a setting the canvas has, with a value inside the setting's range, and each setting is the size its block's capacity row reads
// (units_from); so no correct drawing needs a number the reader cannot enter. The map mirrors SIZE_PROPS in the web's src/judge2/hld/design.js.
test('every size in the HLD drawings and the correct LLD designs can be set on the canvas', () => {
  const { capacity } = require('./judge2-hld-kit')
  const { parseYaml, blocksFromComponents } = require('../judge2/hld/load')
  const blocks = blocksFromComponents(JSON.parse(fs.readFileSync(path.join(__dirname, '..', '..', 'content', 'components.json'), 'utf8')))
  const PROP_OF = {
    server: { copies: 'instances' }, worker: { copies: 'instances' }, function: { copies: 'copies' }, cdn: { copies: 'copies' }, 'load-balancer': { nodes: 'nodes' },
    'realtime-gateway': { nodes: 'instances' }, 'sql-database': { shards: 'shards', replicas: 'replicas' }, 'document-database': { shards: 'shards', replicas: 'replicas' }, 'key-value-store': { shards: 'partitions' },
    'wide-column-database': { shards: 'nodes' }, 'event-stream': { shards: 'partitions' }, 'search-engine': { shards: 'nodes', replicas: 'replicas' }, cache: { nodes: 'nodes' },
  }
  const root = path.join(__dirname, '..', '..', 'content', 'problems2')
  const list = (dir) => (fs.existsSync(dir) ? fs.readdirSync(dir).map((name) => path.join(dir, name)) : [])
  const hld = list(root).flatMap((problem) => list(path.join(problem, 'hld', 'designs')).flatMap(list)).map((full) => {
    const file = path.relative(root, full)
    return { file, parts: parseYaml(fs.readFileSync(full, 'utf8'), file).parts }
  })
  // Why the LLD's correct designs too: 17 live solutions once needed more copies or shards than the canvas took, and only HLD drawings were checked here
  const { loadDesigns } = require('../judge2/lld/calibrate/designs')
  const lld = fs.readdirSync(root).filter((slug) => fs.existsSync(path.join(root, slug, 'lld', 'designs', 'correct'))).flatMap((slug) => {
    const designs = loadDesigns(slug, { root })
    return designs.listed('correct').map((name) => ({ file: `${slug}/lld/${name}`, parts: designs.design(`correct/${name}`).canvas.parts }))
  })
  assert.ok(lld.length > 50, 'the LLD designs were really read')
  let seen = 0
  for (const { file, parts } of [...hld, ...lld]) {
    for (const p of parts) {
      for (const [size, value] of Object.entries(p.sizes ?? {})) {
        const block = Object.hasOwn(blocks, p.kind) ? blocks[p.kind] : p.kind
        // Why passed over: the canvas has no such setting, and the designs that name it pass the HLD judge without it
        if (block === 'cache' && size === 'replicas') continue
        const key = PROP_OF[block]?.[size]
        const def = LOOKUP.get(p.component ?? p.kind).props.find((d) => d.key === key)
        assert.ok(def, `${file}: ${p.id} (${p.kind}) has no setting for ${size}`)
        assert.ok(value >= def.min && value <= def.max, `${file}: ${p.id}.${size}=${value} is outside ${def.key} ${def.min}..${def.max}`)
        seen += 1
      }
    }
  }
  assert.ok(seen > 20, 'the drawings were really read')
  // the load balancer's and the CDN's and the function's setting is the size their capacity row counts units from
  for (const [canvasKind, unitsFrom] of [['load-balancer', 'nodes'], ['cdn', 'copies'], ['function', 'copies']]) assert.strictEqual(capacity.kinds[capacity.byCanvasKind[canvasKind]].unitsFrom, unitsFrom)
})
