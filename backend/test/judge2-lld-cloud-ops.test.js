// tests: the generated operation lists of backend/judge2/lld/cloud/ops/ (made by backend/scripts/cloud-ops/build.py).
// They are what the simulated katta libraries will be compared with, so a gap here would hide a gap there.
const { test } = require('node:test')
const assert = require('node:assert')
const fs = require('fs')
const path = require('path')

const DIR = path.join(__dirname, '..', 'judge2', 'lld', 'cloud', 'ops')
const PROVIDERS = ['aws', 'azure', 'gcp']
// the ceiling the lists were allowed, so detail cannot creep in unnoticed
const MAX_BYTES = 6 * 1024 * 1024

// the sidebar is the truth about which services exist; generic components have no provider
const cloud = JSON.parse(fs.readFileSync(path.join(__dirname, '..', '..', 'content', 'components.json'), 'utf8'))
  .components.filter((c) => c.provider)
// read once: every test looks at the same three files
const files = Object.fromEntries(PROVIDERS.map((p) => [p, JSON.parse(fs.readFileSync(path.join(DIR, `${p}.json`), 'utf8'))]))
const entries = PROVIDERS.flatMap((p) => Object.entries(files[p].services))

test('every cloud component has exactly one entry, in its own provider file, and the other way round', () => {
  // a service added to the sidebar later must not be forgotten (plan section 13)
  for (const p of PROVIDERS) {
    const wanted = cloud.filter((c) => c.provider === p).map((c) => c.id).sort()
    assert.deepStrictEqual(Object.keys(files[p].services).sort(), wanted, p)
  }
  // JSON.parse silently keeps the last of two equal keys, so count the lines that open a service too
  const written = PROVIDERS.flatMap((p) => fs.readFileSync(path.join(DIR, `${p}.json`), 'utf8').match(/^"(aws|azure|gcp)\.[\w-]+":/gm))
  assert.strictEqual(written.length, cloud.length)
  for (const c of cloud) assert.strictEqual(files[c.provider].services[c.id].kind, c.block, c.id)
})

test('every operation has a use and a name that is unique within its service', () => {
  // an operation without a use would be neither built nor refused with a message
  for (const [id, s] of entries) {
    for (const o of s.operations) assert.ok(['run-time', 'management'].includes(o.use), `${id} ${o.name}`)
    assert.strictEqual(new Set(s.operations.map((o) => o.name)).size, s.operations.length, `${id}: duplicate names`)
  }
})

test('management operations carry names only', () => {
  // they are never built, so their fields would only add size
  for (const [id, s] of entries) {
    for (const o of s.operations) {
      if (o.use === 'management') assert.deepStrictEqual(Object.keys(o), ['name', 'use'], `${id} ${o.name}`)
    }
  }
})

test('an empty list is explained: open-source client, or no official package', () => {
  // otherwise a broken introspection target would look like a service with nothing to support
  for (const [id, s] of entries) {
    if (s.operations.length === 0) assert.ok((s.oss && s.client) || s.no_package, id)
    else assert.ok(Object.keys(files[id.split('.')[0]].packages).length > 0, id)
  }
})

test('settings-only services have no run-time operation, and every package has a version', () => {
  // "settings only" promises that no code calls the service
  for (const [id, s] of entries) {
    if (s.settings_only) assert.ok(s.operations.every((o) => o.use === 'management'), id)
  }
  // without versions a list cannot be regenerated or compared
  for (const p of PROVIDERS) {
    for (const [name, v] of Object.entries(files[p].packages)) assert.match(v, /^\d+\.\d+/, name)
  }
})

test('the files stay under 6 MB in all', () => {
  const total = fs.readdirSync(DIR).reduce((sum, f) => sum + fs.statSync(path.join(DIR, f)).size, 0)
  assert.ok(total < MAX_BYTES, `${total} bytes`)
})
