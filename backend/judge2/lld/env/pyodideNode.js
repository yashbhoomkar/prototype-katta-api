// The Environment's PythonRuntime for Node: the one place in the LLD judge that imports Pyodide (plan section 10, D).
// Everything else gets a `runtime` object passed in, so the browser can pass its own Pyodide and tests can pass a fake.
const fs = require('fs')
const { RUNTIME_FILES, runtimeFilePath } = require('../runtime/files')

// Where the katta package lives inside Pyodide's file system; added to sys.path once.
const RUNTIME_ROOT = '/katta_rt'

// Pyodide's string hash is randomised per process unless told otherwise, which would reorder sets of strings
// between runs and make two runs of the same seed print different traces. The browser build must pass the same
// value (PYTHONHASHSEED=0) for browser and server traces to match.
const PYODIDE_ENV = { PYTHONHASHSEED: '0' }

// One runtime per process: loading Pyodide takes seconds, and every request after the first reuses it.
// The promise (not the finished object) is cached so two callers racing at start-up share one load.
let runtimePromise = null

// Writes every runtime file from the single list into Pyodide's file system.
// Reads from disk each time the runtime loads (once per process), so an edited file is picked up on restart.
function installRuntimeFiles(pyodide) {
  for (const rel of RUNTIME_FILES) {
    const target = `${RUNTIME_ROOT}/${rel}`
    pyodide.FS.mkdirTree(target.slice(0, target.lastIndexOf('/')))
    pyodide.FS.writeFile(target, fs.readFileSync(runtimeFilePath(rel), 'utf8'))
  }
  pyodide.runPython(`import sys\nif ${JSON.stringify(RUNTIME_ROOT)} not in sys.path: sys.path.insert(0, ${JSON.stringify(RUNTIME_ROOT)})`)
}

// What the judge says when Python's answer cannot be read, for one test or one stage: a design can make an answer too
// large for a string (hundreds of thousands of recorded calls), and that must end as a verdict, never as a crash
const UNREADABLE = "the design made more output than the judge can read; check for a loop that never ends"

// Why one reader of every answer: each entry point returns JSON text, and each can fail the same way
function readAnswer(call) {
  try {
    return JSON.parse(call())
  } catch (err) {
    const lines = String(err && err.message).trim().split('\n')
    // Why apart: an error the design raised in Python is not "too much output", and its last line names it (the first only says "Traceback")
    const raised = err && err.name === 'PythonError' && err.type !== 'MemoryError'
    const message = raised ? `the run stopped with an error: ${lines[lines.length - 1].slice(0, 300)}` : `${UNREADABLE} (${lines[0].slice(0, 200)})`
    // Why this shape: it is the one a world that cannot be built answers with, which every caller already reports
    return { ok: false, violations: [{ kind: raised ? 'RunStopped' : 'OutputTooLarge', message, file: null, line: null }], error: message, steps: [], traces: [], build: [], wiring: [] }
  }
}

// The small API over the Python entry points. JSON strings cross the boundary both ways: no Pyodide proxy objects
// to destroy, and the same calls work in the browser.
class PythonRuntime {
  constructor(pyodide) {
    this._pyodide = pyodide
    this._host = null
    this._entry = pyodide.pyimport('katta.entry')
  }

  // Makes this runtime able to run compiled programs. sources: { path: text } of runtime/files.js FOREIGN_FILES; host: a
  // ForeignHost (foreign/host.js). Why both are given: a browser fetches them only when a reader chose C++, and Node
  // reads them from disk (env/foreignNode.js).
  enableForeign({ sources, host }) {
    if (this._host) return
    for (const [rel, text] of Object.entries(sources)) {
      const target = `${RUNTIME_ROOT}/${rel}`
      this._pyodide.FS.mkdirTree(target.slice(0, target.lastIndexOf('/')))
      this._pyodide.FS.writeFile(target, text)
    }
    this._pyodide.registerJsModule('katta_host', host)
    // Why: Python remembers which folders it has seen, and this one is new
    this._pyodide.runPython('import importlib; importlib.invalidate_caches()')
    this._host = host
  }

  // The compiled programs of the next design, { file: { hash, wasm (base64) } }.
  addPrograms(programs) {
    if (!this._host) throw new Error('this runtime was not made ready for compiled programs')
    this._host.add(programs)
  }

  // Runs the reader's code in a fresh World: { seed, files: {path: text}, parts: [{name, kind, ...file contents}],
  // latency: {kind: {ms numbers}} (from capacity.yaml, loaded by the host), calls: [{module, function, args, kwargs,
  // advance_ms, request_id, actions: [{part, action, args}]}] } -> { ok, violations, clock_ms, traces,
  // action_results, part_stats }. L6: optional `frontdoor` { endpoints, callers, caller_names } builds main.py, and a
  // call may be { send: { method, path, query, headers, body | raw, caller, client_ip } } through it. L6 part 2:
  // `advance_ms` runs the timeline (katta/timeline.py) and `deliver: true` one step; the answer adds `deliveries`
  // (a trace per worker step, fire, push or function batch) and `timeline` (its counters).
  runInWorld({ seed, files = {}, parts = [], latency = null, calls = [], frontdoor = null }) {
    return readAnswer(() => this._entry.run_world(JSON.stringify({ seed, files, parts, latency, calls, frontdoor })))
  }

  // Runs requests "at the same time" under every schedule of a race (L5, katta/race.py): run_world's input plus
  // { setup: [calls], requests: [{module, function, args, kwargs, request_id}], schedules?, max_single?, max_double? }
  // -> { ok, violations, error, counts, schedules: [{ label, order, responses, traces, tables, ..., matches_serial }] }.
  runRace(request) {
    return readAnswer(() => this._entry.run_race(JSON.stringify(request)))
  }

  // One test's steps in a fresh world (L8, katta/testrun.py): run_world's setup plus { steps: [{ send, captures } |
  // { advance_ms } | { at_once: [sends] }] } -> { ok, violations, steps, bindings, stopped }. Why one call per test:
  // captures feed later steps, so the steps run where the world is; the judging stays here in JavaScript.
  runTest(request) {
    return readAnswer(() => this._entry.run_test(JSON.stringify(request)))
  }

  // The behaviour model over recorded requests (L9, katta/model_judge.py): { model: model.py's text, history: [event],
  // groups: [{ race: [events], after: [events] }] } -> { history: null | reason, groups: [null | reason] }.
  judgeModel(request) {
    return readAnswer(() => this._entry.judge_model(JSON.stringify(request)))
  }

  // "Send a request" (D8, L6): one request through main.py into a world kept between sends. run_world's setup
  // { seed, files, parts, latency, frontdoor: { endpoints, callers, caller_names } } plus { session, reset?, send?,
  // advance_ms?, actions? } -> { ok, violations, rebuilt, main_py, clock_ms, trace, action_results, part_stats }.
  // The world is rebuilt when the setup changes or `reset` is true, so a stale world never answers for a new design.
  sendRequest(request) {
    return readAnswer(() => this._entry.send_request(JSON.stringify(request)))
  }

  // The read-only main.py for { endpoints, callers, caller_names } -> { ok, text, error } (the editor shows it).
  mainPy(request) {
    return readAnswer(() => this._entry.main_py(JSON.stringify(request)))
  }

  // Stages 1 and 2 (L7, katta/entry.py check_design): run_world's setup plus { arrows: [{from, to}] } -> { build:
  // [violations], wiring: [violations] }; wiring is empty while build is not. One world is built for both.
  checkDesign(request) {
    return readAnswer(() => this._entry.check_design(JSON.stringify(request)))
  }

  // Parses and rule-checks many .py files in one call: { path: text } -> { path: { ok, syntax, violations } }.
  parseFiles(files) {
    return JSON.parse(this._entry.parse_files(JSON.stringify({ files }))).files
  }

  // Runs TRUSTED harness code (never the reader's) and returns its last expression as JSON. For tests of the
  // runtime's own classes (clock, random streams), which the reader can never reach.
  evalTrusted(code) {
    return JSON.parse(this._entry.eval_trusted(code))
  }
}

async function createPythonRuntime() {
  // Why this require is inside the function: only this file knows Pyodide exists, and requiring it lazily keeps
  // modules that never run Python (the capacity tests, the problem loader) from paying for it.
  const { loadPyodide } = require('pyodide')
  const pyodide = await loadPyodide({ env: PYODIDE_ENV, stdout: () => {}, stderr: () => {} })
  installRuntimeFiles(pyodide)
  return new PythonRuntime(pyodide)
}

// Returns the process-wide runtime, loading it on first use.
function getPythonRuntime() {
  if (!runtimePromise) {
    // A failed load must not be cached forever: clear it so a later call can retry.
    runtimePromise = createPythonRuntime().catch((err) => { runtimePromise = null; throw err })
  }
  return runtimePromise
}

module.exports = { getPythonRuntime, PythonRuntime, RUNTIME_ROOT, PYODIDE_ENV }
