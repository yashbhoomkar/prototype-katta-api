'use strict'
// Why this file exists: installing the Python side of the harness into a Pyodide instance is the same job in the
// browser and on the server (JUDGE.md 6: one engine everywhere), so it is written once, with no Node-only APIs.
const { ORDER, SOURCES } = require('./pysource')

// Why PYTHONHASHSEED: Pyodide randomises string hashes at start unless told not to, and a set of strings would then
// iterate in a different order in every run (JUDGE.md 6 "the hash seed is fixed").
const PYODIDE_OPTIONS = Object.freeze({ env: { PYTHONHASHSEED: '0' } })

// Makes each harness module a real module in sys.modules (named _ksdk and so on), compiled under its own name so
// the harness's frames can be told from the reader's (whose files are compiled as "user/<file>").
const INSTALLER = `
import sys, types
def _install(name, source):
    m = types.ModuleType(name)
    sys.modules[name] = m
    exec(compile(source, name + '.py', 'exec'), m.__dict__)
`

// bridge: (bodyText) -> answerText, the one synchronous door to the engine (JUDGE.md 6.1). Returns the function that
// is the harness's only entry point: dispatch(method, payloadText) -> resultText.
const installHarness = (pyodide, bridge) => {
  pyodide.runPython(INSTALLER)
  const install = pyodide.globals.get('_install')
  for (const name of ORDER) install(name, SOURCES[name])
  install.destroy()
  pyodide.runPython('del _install')
  const krt = pyodide.pyimport('_krt')
  krt.init(bridge)
  // copy(): dispatch is borrowed from the module proxy, which is destroyed on the next line
  const dispatch = krt.dispatch.copy()
  krt.destroy()
  return dispatch
}

// A host that runs Python in the same thread as the engine: the browser's Web Worker (JUDGE.md 6.2) and the tests.
// Its calls are synchronous underneath; they return promises only so the engine treats every host alike.
const createInProcessHost = (pyodide) => {
  let engine = null
  const dispatch = installHarness(pyodide, (body) => engine.handle(body))
  return {
    attach(e) {
      engine = e
    },
    async call(method, payload) {
      return { result: JSON.parse(dispatch(method, JSON.stringify(payload))), mem: null }
    }
  }
}

module.exports = { installHarness, createInProcessHost, PYODIDE_OPTIONS }
