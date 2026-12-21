// Shared helpers for the LLD runtime tests: one Pyodide per test file (the runtime is cached per process) and small
// wrappers that make a test read as "run this reader code, look at the trace".
const { getPythonRuntime } = require('../judge2/lld/env/pyodideNode')
const { loadLatencyTable } = require('../judge2/lld/load/latencyTable')
const { splitStatements } = require('../judge2/lld/load/sqlStatements')
const { yamlConfig } = require('../judge2/lld/load/workspace')

// Runs one function of one reader module in a fresh world and returns its trace (plus the whole result).
async function runOne(code, fn = 'handle', { seed = 1, args = [], kwargs = {}, extraFiles = {} } = {}) {
  const runtime = await getPythonRuntime()
  const result = runtime.runInWorld({
    seed,
    files: { 'app.py': code, ...extraFiles },
    calls: [{ module: 'app', function: fn, args, kwargs }],
  })
  return { result, trace: result.traces[0] || null }
}

// The static-check violations of reader code, without running anything.
async function violationsOf(code) {
  const runtime = await getPythonRuntime()
  const parsed = runtime.parseFiles({ 'app.py': code })
  return parsed['app.py'].violations
}

// Runs reader code that talks to parts (L4): `parts` are built from the problem's files, `latency` is the capacity.yaml
// table loaded here (the Python runtime never reads files), `calls` default to one `app.handle()`.
async function runWorld({ code, parts = [], calls = [{ module: 'app', function: 'handle' }], seed = 1, latency = loadLatencyTable(), extraFiles = {} }) {
  const runtime = await getPythonRuntime()
  const result = runtime.runInWorld({ seed, files: { 'app.py': code, ...extraFiles }, parts, latency, calls })
  return { result, traces: result.traces, trace: result.traces[0] || null }
}

// A SQL part from the text of its `<name>.sql`, split the way the real loader splits it (statements with line numbers).
const sqlPart = (name, schemaText) => ({ name, kind: 'sql-database', file: `${name}.sql`, statements: splitStatements(schemaText).statements })
// A cache part from the parsed `<name>.yaml` settings.
const cachePart = (name, config = {}) => ({ name, kind: 'cache', file: `${name}.yaml`, config })

// A part whose `<name>.yaml` is parsed the way the real loader parses it: data plus the line of every key, so a refusal
// can name its line. Throws on a YAML syntax error (the loader reports those; a part test should never hit one).
function yamlPart(kind, name, text) {
  const { data, lines, errors } = yamlConfig(`${name}.yaml`, text)
  if (errors.length) throw new Error(`bad YAML in test: ${errors[0].message}`)
  return { name, kind, file: `${name}.yaml`, config: data, lines }
}
const kvPart = (name, text) => yamlPart('key-value-store', name, text)
const docsPart = (name, text) => yamlPart('document-database', name, text)
const blobPart = (name, text) => yamlPart('object-storage', name, text)
const searchPart = (name, text) => yamlPart('search-engine', name, text)
// L4c: messaging parts. A stream's partition count is a canvas setting, passed beside its file.
const queuePart = (name, text) => yamlPart('queue', name, text)
const topicPart = (name, text) => yamlPart('pubsub', name, text)
const streamPart = (name, text, partitions = 1) => ({ ...yamlPart('event-stream', name, text), partitions })
// A wide-column part from the text of its `<name>.cql`, split like a .sql file (Decision 6: real CQL, CREATE TABLE only).
const cqlPart = (name, text) => ({ name, kind: 'wide-column-database', file: `${name}.cql`, statements: splitStatements(text).statements })

module.exports = { runOne, violationsOf, getPythonRuntime, runWorld, sqlPart, cachePart, kvPart, docsPart, cqlPart, blobPart, searchPart, queuePart, topicPart, streamPart, loadLatencyTable }
