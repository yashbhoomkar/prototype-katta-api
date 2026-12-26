// What a new C++ file starts from (cpp/starter.js): the start of every problem compiles, serves its endpoints and says
// "not written yet"; every example call in it runs against the real parts.
const test = require('node:test')
const assert = require('node:assert')
const fs = require('node:fs')
const path = require('node:path')
const YAML = require('yaml')
const { endpoint, world, compile, cppRuntime, skip } = require('./judge2LldCppKit')
const K = require('./judge2LldKit')
const { startOf, writtenRoutes, CLIENTS } = require('../judge2/lld/cpp/starter')

const send = (method, path) => ({ send: { method, path } })
const CONTENT = path.join(__dirname, '../../content/problems2')
const problems = fs.readdirSync(CONTENT).filter((s) => fs.existsSync(path.join(CONTENT, s, 'problem.yaml')))
  .map((slug) => [slug, YAML.parse(fs.readFileSync(path.join(CONTENT, slug, 'problem.yaml'), 'utf8'))]).filter(([, p]) => p.endpoints?.length)
const keys = (p) => p.endpoints.map((e) => `${e.method} ${e.path}`)

test('the start of every problem compiles, and every endpoint of it counts as not written', { skip }, async () => {
  assert.ok(problems.length >= 69)
  // Why a few at a time: each is one run of the compiler
  const waiting = [...problems]
  await Promise.all(Array.from({ length: 4 }, async () => {
    for (let next; (next = waiting.pop());) {
      const [slug, problem] = next
      const text = startOf({ stem: 'app', block: 'server', problem, serves: keys(problem), outgoing: [{ stem: 'store', block: 'sql-database', name: 'store' }] })
      const made = await compile({ 'srv.cpp': text })
      assert.ok(made.ok, `${slug}: ${JSON.stringify(made.errors)}\n${text}`)
      assert.deepStrictEqual(writtenRoutes({ 'srv.cpp': text }).map(([m, p, empty]) => `${m} ${p} ${empty}`), keys(problem).map((k) => `${k} true`), slug)
    }
  }))
})

test('a begun handler counts as written; a call in a comment and a client\'s get do not', () => {
  const text = 'void setup(Router& app) {\n  app.get("/a/{id}", [](std::string id) -> Json {\n    // not_written();\n    return *cache.get("x");\n  });\n  // app.get("/b", ...\n  app.del("/c", 204, []() -> Response { not_written(); });\n}\n'
  assert.deepStrictEqual(writtenRoutes({ 'srv.cpp': text, 'help.h': 'app.get("/d", 1);' }), [['GET', '/a/{id}', false], ['DELETE', '/c', true]])
})

test('a name C++ does not allow still becomes a file that compiles', { skip }, async () => {
  const problem = { endpoints: [{ title: '2 odd "names" \\', method: 'POST', path: '/x/{class}', request: { path_params: { class: { type: 'integer' } }, query: { 'page-no': { type: 'integer', optional: true } }, body: { type: 'object', fields: { new: { type: 'boolean' }, tags: { type: 'list' } } } }, errors: [{ status: 404, code: 'not_found', when: 'it is gone \\' }] }] }
  const made = await compile({ 'srv.cpp': startOf({ stem: 'app', block: 'server', problem, serves: keys(problem), outgoing: [{ stem: 'new', block: 'cache', name: 'new' }] }) })
  assert.ok(made.ok, JSON.stringify(made.errors))
})

test('a worker\'s start compiles; a part without C++ has none', { skip }, async () => {
  const made = await compile({ 'srv.cpp': startOf({ stem: 'w', block: 'worker', problem: {}, serves: [], outgoing: [{ stem: 'push', block: 'external-service', name: 'push' }] }) })
  assert.ok(made.ok, JSON.stringify(made.errors))
  assert.strictEqual(startOf({ stem: 'f', block: 'function', problem: {}, serves: [], outgoing: [] }), null)
})

// Why one part per kind with these names: the example calls name a table `items`, and an index like the part
const PARTS = {
  'sql-database': K.sqlPart('box', 'CREATE TABLE items (id TEXT PRIMARY KEY, name TEXT);'),
  'wide-column-database': K.cqlPart('box', 'CREATE TABLE items (id text PRIMARY KEY, name text);'),
  cache: K.cachePart('box'),
  'key-value-store': K.kvPart('box', 'tables:\n  box:\n    partition_key: {name: id, type: S}\n'),
  'document-database': K.docsPart('box', 'collections:\n  box: {}\n'),
  queue: K.queuePart('box', 'queues:\n  box: {}\n'),
  'event-stream': K.streamPart('box', 'topics:\n  box: {}\n'),
  'object-storage': K.blobPart('box', 'buckets:\n  box: {}\n'),
  'search-engine': K.searchPart('box', 'indexes:\n  box:\n    fields:\n      name: {type: text}\n'),
}
for (const [kind, client] of Object.entries(CLIENTS)) {
  test(`${kind}: every example call of its comment runs`, { skip }, async () => {
    const calls = client.rows('box').map(([code]) => `    ${code};`)
    const text = `#include "katta.h"\nusing namespace katta;\n${client.type} box("box");\nvoid setup(Router& app) {\n  app.get("/run", []() -> Json {\n${calls.join('\n')}\n    return "ran";\n  });\n  app.get("/away", []() -> Json {\n    try {\n  ${calls[0]}\n    } catch (const ${client.away}&) { return "away"; }\n    return "there";\n  });\n}\n`
    const made = await compile({ 'srv.cpp': text })
    assert.ok(made.ok, JSON.stringify(made.errors))
    const runtime = await cppRuntime()
    runtime.addPrograms(made.programs)
    const out = runtime.runInWorld({ ...world({ 'srv.cpp': text }, made.programs, { parts: [PARTS[kind]], endpoints: [endpoint('GET', '/run'), endpoint('GET', '/away')] }),
      calls: [send('GET', '/run'), { actions: [{ part: 'box', action: 'kill' }] }, send('GET', '/away')] })
    assert.deepStrictEqual(out.violations, [])
    if (process.env.SHOW) console.log(JSON.stringify(out.traces).slice(0, 1500))
    assert.deepStrictEqual(out.traces.filter((t) => t.response).map((t) => t.response.body), ['ran', 'away'])
  })
}
