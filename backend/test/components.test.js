// tests: the components file (validation, fail fast) and GET /v1/components
const { test, after } = require('node:test')
const assert = require('node:assert')
const fs = require('fs')
const os = require('os')
const path = require('path')
const { loadComponents } = require('../services/componentStore')
const { DOCS_PREFIXES, ROLES } = require('../models/Component')
const { serveApp, componentStore } = require('./helpers')

// the real file is the fixture, so a bad committed components.json fails the tests too
const realFile = path.join(__dirname, '..', '..', 'content', 'components.json')
const real = JSON.parse(fs.readFileSync(realFile, 'utf8'))

const servers = []
after(() => servers.forEach((s) => s.close()))

// writes a components file into a temp dir and returns its path
const makeFile = (content) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'katta-components-'))
  const file = path.join(dir, 'components.json')
  fs.writeFileSync(file, typeof content === 'string' ? content : JSON.stringify(content))
  return file
}

// a tiny valid file with one block and one service, so each test breaks exactly one thing
const small = () => ({
  categories: [{ id: 'data', title: 'Data' }],
  providers: [{ id: 'aws', title: 'AWS' }],
  components: [
    {
      id: 'cache', title: 'Cache', category: 'data', provider: null, block: null, aliases: ['redis'], summary: 'Keeps hot data in memory.',
      role: 'cache',
      props: [
        { key: 'nodes', title: 'Nodes', kind: 'int', min: 1, max: 100, default: 1, unit: 'nodes' },
        { key: 'hitRatio', title: 'Hit ratio', kind: 'number', min: 0, max: 0.99, default: 0.9, unit: 'ratio' },
        { key: 'persist', title: 'Persist to disk', kind: 'bool', default: false },
      ],
      model: { capacity: { read: 50000, write: 50000 }, latencyMs: { read: 1, write: 1 }, units: 'nodes' },
    },
    { id: 'aws.elasticache', title: 'ElastiCache', category: 'data', provider: 'aws', block: 'cache', aliases: ['redis'], summary: 'Managed in-memory cache.', docs: 'https://aws.amazon.com/elasticache/' },
  ],
})
const load = (obj) => loadComponents(makeFile(obj))
const withComponent = (patch, index = 0) => {
  const obj = small()
  obj.components[index] = { ...obj.components[index], ...patch }
  return obj
}

// Intent: the shipped file has exactly what the contract promises: 35 generic blocks, 7 categories, 3 providers
test('the real components file loads: 35 blocks, 7 categories, 3 providers', () => {
  assert.strictEqual(real.categories.length, 7)
  assert.deepStrictEqual(real.providers.map((p) => p.id), ['aws', 'gcp', 'azure'])
  assert.deepStrictEqual(real.providers.map((p) => p.title), ['AWS', 'Google Cloud', 'Microsoft Azure'])
  const blocks = real.components.filter((c) => c.provider === null)
  assert.strictEqual(blocks.length, 35)
  assert.strictEqual(componentStore.lookup.size, real.components.length)
  // per category, as listed in the brief, so a dropped block is noticed
  const perCategory = Object.fromEntries(real.categories.map((c) => [c.id, blocks.filter((b) => b.category === c.id).length]))
  assert.deepStrictEqual(perCategory, { edge: 7, compute: 5, data: 14, messaging: 5, security: 2, operations: 1, ai: 1 })
})

// Intent: the sidebar's default view is made of these, so every block must be searchable and explained
test('every generic block has a summary and search aliases', () => {
  for (const c of real.components) {
    assert.ok(c.summary.length > 0 && c.summary.length <= 160, c.id)
    assert.ok(c.aliases.length > 0, c.id)
  }
  assert.ok(real.components.find((c) => c.id === 'cache').aliases.includes('redis'))
})

// Intent: the shipped list is big enough to be useful to a designer and stays balanced, so one cloud is never an afterthought
// and a bad merge that drops a block of services is noticed
test('the real file has 100 to 200 services, at least 30 per provider, each filling a generic block', () => {
  const services = real.components.filter((c) => c.provider !== null)
  assert.ok(services.length >= 100 && services.length <= 200, `services: ${services.length}`)
  const blockIds = new Set(real.components.filter((c) => c.provider === null).map((c) => c.id))
  for (const p of real.providers) {
    const n = services.filter((c) => c.provider === p.id).length
    assert.ok(n >= 30, `${p.id} has ${n} services`)
  }
  for (const s of services) {
    assert.ok(blockIds.has(s.block), `${s.id} names block ${s.block}`)
    // the category must follow the block, otherwise the sidebar groups a service away from its block
    assert.strictEqual(s.category, real.components.find((c) => c.id === s.block).category, s.id)
  }
  assert.strictEqual(new Set(real.components.map((c) => c.id)).size, real.components.length)
})

// Intent: every service can be checked against the provider's own page, and no block pretends to have one
test('every real service has an official docs link and no block has one', () => {
  for (const c of real.components) {
    if (c.provider === null) assert.strictEqual(c.docs, undefined, c.id)
    else assert.ok(DOCS_PREFIXES.some((p) => c.docs.startsWith(p)), `${c.id}: ${c.docs}`)
  }
})

// Intent: the docs link must reach the browser unchanged, so the sidebar can show a "docs" link without any lookup
test('docs is part of the served service entries', async () => {
  const url = await serveApp(servers)
  const body = await (await fetch(`${url}/v1/components`)).json()
  const svc = body.components.find((c) => c.id === real.components.find((x) => x.provider).id)
  assert.match(svc.docs, /^https:\/\//)
})

// Intent: the sidebar loads this before sign-in, and it is cached like the other public content
test('GET /v1/components is public, with ETag, 304 and a public cache header', async () => {
  const url = await serveApp(servers)
  const res = await fetch(`${url}/v1/components`)
  assert.strictEqual(res.status, 200)
  assert.match(res.headers.get('cache-control'), /^public, max-age=300/)
  const etag = res.headers.get('etag')
  assert.ok(etag)
  const body = await res.json()
  assert.deepStrictEqual(Object.keys(body), ['categories', 'providers', 'components'])
  assert.deepStrictEqual(body, real)
  const again = await fetch(`${url}/v1/components`, { headers: { 'If-None-Match': etag } })
  assert.strictEqual(again.status, 304)
  const other = await fetch(`${url}/v1/components`, { headers: { 'If-None-Match': '"nope"' } })
  assert.strictEqual(other.status, 200)
})

// Intent: a valid file loads, a service may be listed before the block it names, and retired components stay valid ids
test('a valid file loads; services may come before their block; retired is allowed and keeps the id', () => {
  const store = load(small())
  assert.deepStrictEqual([...store.lookup.keys()], ['cache', 'aws.elasticache'])
  const reversed = small()
  reversed.components.reverse()
  assert.strictEqual(load(reversed).lookup.size, 2)
  const retired = withComponent({ retired: true })
  assert.ok(load(retired).lookup.has('cache'))
})

// Intent: a bad file must stop the deploy and list every problem at once, so one attempt shows all fixes
test('validation failures are listed together in one error', () => {
  const bad = {
    categories: [{ id: 'data', title: 'Data' }, { id: 'data', title: 'Again' }],
    providers: [{ id: 'aws', title: 'AWS' }],
    components: [
      // duplicate id, unknown category, a block that names a provider, a bad alias and a long summary
      { id: 'cache', title: 'Cache', category: 'data', provider: null, block: null, aliases: ['Redis'], summary: 'ok' },
      { id: 'cache', title: 'Cache 2', category: 'nowhere', provider: null, block: null, aliases: [], summary: 'x'.repeat(161) },
      { id: 'queue', title: 'Queue', category: 'data', provider: 'aws', block: null, aliases: ['a', 'a'], summary: 'ok', docs: 'https://aws.amazon.com/queue/' },
      // a service whose block does not exist, and whose id does not start with its provider
      { id: 'aws.thing', title: 'Thing', category: 'data', provider: 'aws', block: 'ghost', aliases: [], summary: 'ok', docs: 'https://aws.amazon.com/thing/' },
      { id: 'thing', title: 'Thing', category: 'data', provider: 'aws', block: 'cache', aliases: [], summary: 'ok', retired: 'yes', docs: 'https://aws.amazon.com/thing/' },
    ],
  }
  assert.throws(() => load(bad), (err) => {
    const m = err.message
    assert.match(m, /^Component load failed:/)
    for (const part of [
      'categories[1].id "data" is duplicated',
      'components[1].id "cache" is duplicated',
      'components[1] (cache).category must be one of the categories',
      'components[1] (cache).summary must be a non-empty string of at most 160 characters',
      'components[0] (cache).aliases[0] must be a lowercase',
      'components[2] (queue).aliases[1] "a" is duplicated',
      'components[2] (queue).id of a service must look like aws.<name>',
      'components[2] (queue).block must be the id of a generic block',
      'components[3] (aws.thing).block must be the id of a generic block',
      'components[4] (thing).retired must be true or false',
    ]) assert.ok(m.includes(part), `missing: ${part}\n${m}`)
    return true
  })
})

// Intent: each rule on its own, so a failure names exactly one cause
test('each component rule is enforced', () => {
  const fails = (obj, part) => assert.throws(() => load(obj), (err) => err.message.includes(part), part)
  fails(withComponent({ block: 'cache' }), 'block must be null for a generic block')
  fails(withComponent({ provider: 'gcp' }), 'provider must be null or one of the providers')
  fails(withComponent({ id: 'Cache' }), 'id of a generic block must match ^[a-z0-9-]+$')
  fails(withComponent({ id: 'a.b' }), 'id of a generic block must match')
  fails(withComponent({ title: 'x'.repeat(61) }), 'title must be a non-empty string of at most 60 characters')
  fails(withComponent({ summary: '' }), 'summary must be a non-empty string')
  fails(withComponent({ aliases: Array.from({ length: 13 }, (_, i) => `w${i}`) }), 'aliases must be an array of at most 12 items')
  fails(withComponent({ aliases: ['ok', ' padded '] }), 'aliases[1] must be a lowercase')
  fails(withComponent({ aliases: 'redis' }), 'aliases must be an array')
  fails(withComponent({ colour: 'red' }), 'colour is not a known field')
  fails(withComponent({ block: null }, 1), 'block must be the id of a generic block')
  // a service may not name another service as its block
  const chained = small()
  chained.components.push({ id: 'aws.other', title: 'Other', category: 'data', provider: 'aws', block: 'aws.elasticache', aliases: [], summary: 'ok', docs: 'https://aws.amazon.com/' })
  fails(chained, 'components[2] (aws.other).block must be the id of a generic block')
  // docs: a good link passes elsewhere; each bad case is refused with the same message
  const docsMsg = 'docs must be an https link'
  fails(withComponent({ docs: 'http://aws.amazon.com/elasticache/' }, 1), docsMsg)
  fails(withComponent({ docs: 'https://example.com/elasticache/' }, 1), docsMsg)
  fails(withComponent({ docs: 'https://aws.amazon.com.evil.example/x' }, 1), docsMsg)
  fails(withComponent({ docs: 'https://aws.amazon.com/' }, 1), docsMsg)
  fails(withComponent({ docs: 'https://aws.amazon.com/a b' }, 1), docsMsg)
  fails(withComponent({ docs: 42 }, 1), docsMsg)
  const noDocs = small()
  delete noDocs.components[1].docs
  fails(noDocs, 'components[1] (aws.elasticache).docs must be an https link')
  fails(withComponent({ docs: 'https://aws.amazon.com/cache/' }, 0), 'docs is not allowed on a generic block')
  fails({ ...small(), extra: 1 }, 'extra is not a known field')
  fails({ ...small(), categories: [] }, 'categories must be a non-empty array')
  fails({ ...small(), components: [] }, 'components must be a non-empty array')
  fails([], 'must be a JSON object')
})

// Intent: a missing or unreadable file must stop startup, never boot an empty sidebar that looks healthy
test('a missing file or invalid JSON stops the load', () => {
  assert.throws(() => loadComponents(path.join(os.tmpdir(), 'katta-no-such-components.json')), /components file not found/)
  assert.throws(() => loadComponents(makeFile('{ nope')), /^Error: Component load failed:\n- invalid JSON/)
})

// ---- how each component works (API-DESIGN 3.3.3): role, props, model ----

// Intent: every generic block says how traffic moves through it, with one of the nine roles, and the roles are the contract's
test('the real file gives all 35 blocks a role, settings and a model, and the services none', () => {
  assert.deepStrictEqual(ROLES, ['source', 'proxy', 'edge-cache', 'compute', 'cache', 'store', 'queue', 'fanout', 'sink'])
  const blocks = real.components.filter((c) => c.provider === null)
  const byRole = {}
  for (const b of blocks) {
    assert.ok(ROLES.includes(b.role), b.id)
    assert.ok(Array.isArray(b.props), b.id)
    assert.ok(b.model && b.model.latencyMs, b.id)
    byRole[b.role] = (byRole[b.role] || []).concat(b.id)
  }
  // the role table of the contract (compared sorted, because the file lists blocks by category), so a block moved to another role is noticed
  for (const list of Object.values(byRole)) list.sort()
  const sorted = (o) => Object.fromEntries(Object.entries(o).map(([k, v]) => [k, [...v].sort()]))
  assert.deepStrictEqual(byRole, sorted({
    source: ['client', 'scheduler'],
    proxy: ['dns', 'waf', 'load-balancer', 'api-gateway'],
    'edge-cache': ['cdn'],
    compute: ['server', 'function', 'worker', 'workflow', 'realtime-gateway', 'ml-model'],
    cache: ['cache'],
    store: ['sql-database', 'key-value-store', 'document-database', 'wide-column-database', 'graph-database', 'time-series-database', 'search-engine', 'vector-database', 'object-storage', 'file-storage', 'data-warehouse', 'coordination-service'],
    queue: ['queue'],
    fanout: ['event-stream', 'pubsub', 'data-pipeline'],
    sink: ['external-service', 'notification', 'identity', 'secrets', 'monitoring'],
  }))
  for (const c of real.components.filter((x) => x.provider !== null)) {
    assert.deepStrictEqual([c.role, c.props, c.model], [undefined, undefined, undefined], c.id)
  }
})

// Intent: the numbers are the table's, so a typo in a capacity or a default is caught here and not in a reader's run
test('a few blocks carry exactly the contract numbers', () => {
  const block = (id) => real.components.find((c) => c.id === id)
  const prop = (id, key) => block(id).props.find((p) => p.key === key)
  assert.deepStrictEqual(block('server').model, { capacity: { read: 500, write: 500 }, latencyMs: { read: 20, write: 20 }, units: 'instances' })
  assert.deepStrictEqual(block('sql-database').model, { capacity: { read: 5000, write: 1000 }, latencyMs: { read: 5, write: 10 }, units: 'shards', readReplicas: 'replicas', readFromReplicas: 'readFromReplicas' })
  assert.deepStrictEqual(block('cache').model, { capacity: { read: 50000, write: 50000 }, latencyMs: { read: 1, write: 1 }, units: 'nodes' })
  assert.deepStrictEqual(block('data-warehouse').model.capacity, { read: 50, write: 10000 })
  assert.strictEqual(block('load-balancer').model.capacity, null)
  assert.deepStrictEqual(prop('client', 'rps'), { key: 'rps', title: 'Requests per second', kind: 'int', min: 1, max: 1000000, default: 1000, unit: 'req/s' })
  assert.strictEqual(prop('client', 'readRatio').default, 0.9)
  assert.strictEqual(prop('cdn', 'hitRatio').default, 0.8)
  assert.strictEqual(prop('cache', 'hitRatio').default, 0.9)
  assert.strictEqual(prop('server', 'instances').default, 2)
  assert.strictEqual(prop('document-database', 'readFromReplicas').default, false)
  assert.strictEqual(prop('sql-database', 'readFromReplicas').default, true)
  assert.strictEqual(prop('event-stream', 'partitions').default, 6)
})

// Intent: the settings reach the frontend unchanged (it renders the panel from them), and a service resolves to its block's behaviour
test('GET /v1/components serves the settings, and the lookup resolves services to their block', async () => {
  const url = await serveApp(servers)
  const body = await (await fetch(`${url}/v1/components`)).json()
  const server = body.components.find((c) => c.id === 'server')
  assert.strictEqual(server.role, 'compute')
  assert.strictEqual(server.props[0].key, 'instances')
  const lookup = componentStore.lookup
  const service = real.components.find((c) => c.block === 'cache')
  const entry = lookup.get(service.id)
  assert.strictEqual(entry.id, service.id)
  assert.strictEqual(entry.block, 'cache')
  assert.strictEqual(entry.role, 'cache')
  // shares the block's own objects, so a service costs nothing extra to resolve
  assert.strictEqual(entry.props, lookup.get('cache').props)
  assert.strictEqual(entry.defaults.hitRatio, 0.9)
  assert.strictEqual(entry.propsByKey.get('nodes').max, 100)
  assert.strictEqual(entry.title, service.title)
})

// the valid fixture with one change to its cache block's behaviour, so each test breaks exactly one rule
const withBlock = (change) => {
  const obj = small()
  change(obj.components[0])
  return obj
}
const failsWith = (obj, part) => assert.throws(() => load(obj), (err) => err.message.includes(part), part)

// Intent: a bad role, settings or model stops the deploy with a message that names the block and the field
test('role, props and model are validated, with every error listed', () => {
  failsWith(withBlock((b) => { b.role = 'database' }), 'components[0] (cache).role must be one of source, proxy')
  failsWith(withBlock((b) => { delete b.role }), 'role must be one of')
  failsWith(withBlock((b) => { delete b.props }), 'props must be an array')
  failsWith(withBlock((b) => { delete b.model }), 'model must be an object')
  // props
  failsWith(withBlock((b) => { b.props.push({ ...b.props[0] }) }), 'props[3].key "nodes" is duplicated')
  failsWith(withBlock((b) => { b.props[0].key = 'Bad key' }), 'props[0].key must match')
  failsWith(withBlock((b) => { b.props[0].kind = 'text' }), 'props[0].kind must be one of int, number, bool')
  failsWith(withBlock((b) => { b.props[0].default = 0 }), 'props[0] must have min <= default <= max')
  failsWith(withBlock((b) => { b.props[0].min = 200 }), 'props[0] must have min <= default <= max')
  failsWith(withBlock((b) => { b.props[0].default = 1.5 }), 'props[0].default must be a whole number')
  failsWith(withBlock((b) => { b.props[1].max = Infinity }), 'props[1].max must be a finite number')
  failsWith(withBlock((b) => { b.props[1].max = null }), 'props[1].max must be a finite number')
  failsWith(withBlock((b) => { delete b.props[0].unit }), 'props[0].unit must be null or a string')
  failsWith(withBlock((b) => { b.props[2].default = 'no' }), 'props[2].default must be true or false')
  failsWith(withBlock((b) => { b.props[2].min = 0 }), 'props[2].min is not allowed on a bool setting')
  failsWith(withBlock((b) => { b.props[0].colour = 'red' }), 'props[0].colour is not a known field')
  failsWith(withBlock((b) => { b.props[0] = 'nodes' }), 'props[0] must be an object')
  // the settings the engine reads by name must exist
  failsWith(withBlock((b) => { b.props = b.props.filter((p) => p.key !== 'hitRatio') }), 'props must declare "hitRatio"')
  // model
  failsWith(withBlock((b) => { b.model.capacity = { read: 0, write: 5 } }), 'model.capacity must be null or { read, write } of positive numbers')
  failsWith(withBlock((b) => { b.model.capacity = 5 }), 'model.capacity must be null or')
  failsWith(withBlock((b) => { b.model.capacity.extra = 1 }), 'model.capacity.extra is not a known field')
  failsWith(withBlock((b) => { b.model.latencyMs = { read: -1, write: 1 } }), 'model.latencyMs must be { read, write }')
  failsWith(withBlock((b) => { delete b.model.latencyMs }), 'model.latencyMs must be { read, write }')
  failsWith(withBlock((b) => { b.model.units = 'ghost' }), 'model.units must name a declared int setting')
  failsWith(withBlock((b) => { b.model.units = 'hitRatio' }), 'model.units must name a declared int setting')
  failsWith(withBlock((b) => { b.model.capacity = null }), 'model.units needs a capacity to scale')
  failsWith(withBlock((b) => { b.model.readReplicas = 'persist' }), 'model.readReplicas must name a declared int setting')
  failsWith(withBlock((b) => { b.model.readFromReplicas = 'nodes' }), 'model.readFromReplicas must name a declared bool setting')
  failsWith(withBlock((b) => { b.model.readFromReplicas = 'persist' }), 'model.readFromReplicas needs readReplicas')
  failsWith(withBlock((b) => { b.model.speed = 1 }), 'model.speed is not a known field')
  // a valid replica pair loads
  const ok = withBlock((b) => {
    b.props.push({ key: 'replicas', title: 'Replicas', kind: 'int', min: 0, max: 5, default: 0, unit: 'replicas' })
    b.model.readReplicas = 'replicas'
    b.model.readFromReplicas = 'persist'
  })
  assert.ok(load(ok).lookup.get('cache').model.readReplicas)
  // several faults come out together in one message
  const many = withBlock((b) => { b.role = 'x'; b.props[0].kind = 'y'; b.model.units = 'z' })
  assert.throws(() => load(many), (err) => ['role must be one of', 'props[0].kind must be', 'model.units must name'].every((p) => err.message.includes(p)))
})

// Intent: a service inherits its block's behaviour, so a copy on the service could only disagree and is refused
test('a service may not carry a role, props or model', () => {
  failsWith({ ...small(), components: [small().components[0], { ...small().components[1], role: 'cache' }] }, 'role is not allowed on a service')
  failsWith({ ...small(), components: [small().components[0], { ...small().components[1], props: [] }] }, 'props is not allowed on a service')
  failsWith({ ...small(), components: [small().components[0], { ...small().components[1], model: {} }] }, 'model is not allowed on a service')
})

// Intent: a block the engine treats specially must declare the settings the engine reads, or a typo would turn into NaN in a run
test('blocks with special engine behaviour must declare their settings', () => {
  const server = (props) => ({
    ...small(),
    components: [{ id: 'server', title: 'Server', category: 'data', provider: null, block: null, aliases: [], summary: 'A server.', role: 'compute', props, model: { capacity: null, latencyMs: { read: 1, write: 1 } } }],
  })
  failsWith(server([]), 'props must declare "instances"')
  failsWith(server([]), 'props must declare "autoscale"')
  failsWith(server([]), 'props must declare "maxInstances"')
})
