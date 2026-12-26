// Helpers of the C++ tests: one server on a small canvas, compiled once per text, asked through main.py.
const { getPythonRuntime, loadLatencyTable, sqlPart } = require('./judge2LldKit')
const { enableForeign } = require('../judge2/lld/env/foreignNode')
const { compileDesign } = require('../judge2/lld/cpp/compile')
const { isInstalled } = require('../judge2/lld/cpp/toolchain')

// Why skipped at home and never in CI: the compiler is 300 MB that a change of, say, a route does not need, but a pull
// request must not pass because nobody had it
const skip = !isInstalled() && !process.env.CI && 'the C++ compiler is not installed (npm run cpp:install)'
if (!isInstalled() && process.env.CI) throw new Error('CI must install the C++ compiler first (npm run cpp:install)')

const FILE = 'srv.cpp'
const compiled = new Map()
async function compile(files) {
  const given = typeof files === 'string' ? { [FILE]: files } : files
  const key = JSON.stringify(given)
  // Why only these: a helper file belongs to the part whose file includes it
  const parts = Object.keys(given).filter((name) => name === FILE || name === 'w.cpp')
  if (!compiled.has(key)) compiled.set(key, compileDesign({ files: given, parts }))
  return compiled.get(key)
}

async function cppRuntime() {
  const runtime = await getPythonRuntime()
  enableForeign(runtime)
  return runtime
}

// The world's input for a design of one server `srv` and its parts. Why every method is an endpoint of one path: the
// tests are about the program, not about main.py.
function world(source, programs, { parts = [], copies = 2, seed = 1, endpoints }) {
  return {
    seed, latency: loadLatencyTable(), files: typeof source === 'string' ? { [FILE]: source } : source,
    parts: [{ name: 'srv', kind: 'server', copies, file: FILE, program: programs[FILE].hash }, ...parts],
    frontdoor: { endpoints, callers: { app: { enter: 'srv' } }, caller_names: { app: 'The app' } },
  }
}

const endpoint = (method, path) => ({ id: `${method} ${path}`.replace(/[^a-z]+/gi, '_'), method, path, name: 'x', called_by: ['app'], success: { status: 200 } })

// Runs `calls` ([method, path, body?, extra?]) one after another in a fresh world
async function ask(source, calls, options = {}) {
  const runtime = await cppRuntime()
  const made = await compile(source)
  if (!made.ok) throw new Error(JSON.stringify(made.errors))
  runtime.addPrograms(made.programs)
  const endpoints = options.endpoints || [...new Set(calls.map(([m, p]) => `${m} ${p}`))].map((k) => endpoint(...k.split(' ')))
  return runtime.runInWorld({
    ...world(source, made.programs, { ...options, endpoints }),
    calls: calls.map(([method, path, body, extra]) => ({ send: { method, path, ...(body === undefined ? {} : { body }), ...extra } })),
  })
}

module.exports = { skip, FILE, compile, cppRuntime, world, endpoint, ask, sqlPart }
