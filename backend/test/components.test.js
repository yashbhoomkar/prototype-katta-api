// tests: the components file (validation, fail fast) and GET /v1/components
const { test, after } = require('node:test')
const assert = require('node:assert')
const fs = require('fs')
const os = require('os')
const path = require('path')
const { loadComponents } = require('../services/componentStore')
const { DOCS_PREFIXES } = require('../models/Component')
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
    { id: 'cache', title: 'Cache', category: 'data', provider: null, block: null, aliases: ['redis'], summary: 'Keeps hot data in memory.' },
    { id: 'aws.elasticache', title: 'ElastiCache', category: 'data', provider: 'aws', block: 'cache', aliases: ['redis'], summary: 'Managed in-memory cache.', docs: 'https://aws.amazon.com/elasticache/' },
  ],
})
const load = (obj) => loadComponents(makeFile(obj))
const withComponent = (patch, index = 0) => {
  const obj = small()
  obj.components[index] = { ...obj.components[index], ...patch }
  return obj
}

// Intent: the shipped file has exactly what the contract promises: 34 generic blocks, 7 categories, 3 providers
test('the real components file loads: 34 blocks, 7 categories, 3 providers', () => {
  assert.strictEqual(real.categories.length, 7)
  assert.deepStrictEqual(real.providers.map((p) => p.id), ['aws', 'gcp', 'azure'])
  assert.deepStrictEqual(real.providers.map((p) => p.title), ['AWS', 'Google Cloud', 'Microsoft Azure'])
  const blocks = real.components.filter((c) => c.provider === null)
  assert.strictEqual(blocks.length, 34)
  assert.strictEqual(componentStore.ids.size, real.components.length)
  // per category, as listed in the brief, so a dropped block is noticed
  const perCategory = Object.fromEntries(real.categories.map((c) => [c.id, blocks.filter((b) => b.category === c.id).length]))
  assert.deepStrictEqual(perCategory, { edge: 7, compute: 5, data: 13, messaging: 5, security: 2, operations: 1, ai: 1 })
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
  assert.deepStrictEqual([...store.ids], ['cache', 'aws.elasticache'])
  const reversed = small()
  reversed.components.reverse()
  assert.strictEqual(load(reversed).ids.size, 2)
  const retired = withComponent({ retired: true })
  assert.ok(load(retired).ids.has('cache'))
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
