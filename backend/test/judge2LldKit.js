// Shared helpers for the LLD runtime tests: one Pyodide per test file (the runtime is cached per process) and small
// wrappers that make a test read as "run this reader code, look at the trace".
const { getPythonRuntime } = require('../judge2/lld/env/pyodideNode')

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

module.exports = { runOne, violationsOf, getPythonRuntime }
