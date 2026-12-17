'use strict'
// Why this file exists: JUDGE.md 6.1 puts the reader's Python in a worker thread of the judge-runner, away from the
// supervisor that holds the hidden tests and decides the verdict. This is the worker: Pyodide, the harness, and a
// bridge whose only way out is a message to the supervisor. It decides nothing.
const { parentPort, workerData } = require('node:worker_threads')
const path = require('node:path')
const { pathToFileURL } = require('node:url')
const C = require('../core/constants')
const { installHarness, PYODIDE_OPTIONS } = require('../core/pyinit')
const { limitMemoryMax } = require('./wasmLimits')

const post = parentPort.postMessage.bind(parentPort)
// requested: the biggest heap size the program ever asked emscripten for; oom: a request that the wasm maximum refused
const state = { oom: false, requested: 0 }

// ---- memory: JUDGE.md 6.1 "Memory" ----
// Why patch WebAssembly.instantiate: this is the only place the module bytes pass through before they are compiled.
// Why wrap emscripten_resize_heap: it is what the allocator calls when it needs more memory; a `false` answer means the
// program needed more than the maximum, which is Memory Limit Exceeded even when the Python code catches the MemoryError.
// Why the wrapper also records the size asked for: emscripten grows the heap about 20% past what was requested (spare
// room for the next allocation), so HEAPU8.byteLength can read 260 MB for a program that needed 221 MB. Judging the
// program's own request (JUDGE.md 5.3) keeps a program under the limit from failing on the allocator's headroom.
const realInstantiate = WebAssembly.instantiate
WebAssembly.instantiate = function (source, imports) {
  const isBytes = source instanceof ArrayBuffer || ArrayBuffer.isView(source)
  if (isBytes && source.byteLength > 1e6) {
    source = limitMemoryMax(source, C.MEMORY_MAX_PAGES)
    const env = imports && imports.env
    if (env && typeof env.emscripten_resize_heap === 'function') {
      const resize = env.emscripten_resize_heap
      env.emscripten_resize_heap = (size) => {
        if (size > state.requested) state.requested = size
        const ok = resize(size)
        if (!ok) state.oom = true
        return ok
      }
    }
  }
  return realInstantiate.call(this, source, imports)
}

// ---- the bridge: JUDGE.md 6.1 "An SDK call from Python is a message to the supervisor, answered synchronously" ----
// ctrl[0] is 0 while the worker waits and 1 when the answer is written; ctrl[1] is its length in bytes.
const ctrl = new Int32Array(workerData.sab, 0, 2)
const data = new Uint8Array(workerData.sab, 8)
const decoder = new TextDecoder()

const bridge = (body) => {
  post({ t: 'bridge', body })
  Atomics.wait(ctrl, 0, 0)
  const len = Atomics.load(ctrl, 1)
  const copy = new Uint8Array(len) // a TextDecoder will not read a shared buffer, so the answer is copied out first
  copy.set(data.subarray(0, len))
  Atomics.store(ctrl, 0, 0)
  return decoder.decode(copy)
}

// ---- host globals: JUDGE.md 6.1 "Extra layers inside the worker" ----
// Why removed after loading: Pyodide needs them to start; reader code never needs them, and the Python import hook
// already blocks js and pyodide, so this is the second lock on the same door.
const STRIPPED = ['process', 'Buffer', 'fetch', 'Headers', 'Request', 'Response', 'FormData', 'WebSocket', 'EventSource', 'XMLHttpRequest', 'Worker', 'MessageChannel', 'MessagePort', 'MessageEvent', 'BroadcastChannel', 'navigator', 'Blob', 'File', 'require', 'module', 'exports', 'global']
const stripHostGlobals = () => {
  for (const name of STRIPPED) {
    try {
      delete globalThis[name]
    } catch (e) {
      // a property that cannot be deleted is overwritten below
    }
    try {
      Object.defineProperty(globalThis, name, { value: undefined, writable: false, configurable: false })
    } catch (e) {
      // already locked
    }
  }
}

const start = async () => {
  const dir = workerData.pyodideDir
  const { loadPyodide } = await import(pathToFileURL(path.join(dir, 'pyodide.mjs')).href)
  const py = await loadPyodide({ indexURL: dir + path.sep, ...PYODIDE_OPTIONS, stdout: () => {}, stderr: () => {} })
  const dispatch = installHarness(py, bridge)
  stripHostGlobals()
  state.oom = false
  // The size is tracked here, in JavaScript, outside Python's reach: WebAssembly memory never shrinks, so the largest request is the high-water mark.
  // Why the byteLength fallback: a program that never had to grow the heap made no request, and its size is the starting one.
  const memory = () => ({ highWater: state.requested || py._module.HEAPU8.byteLength, oom: state.oom })

  parentPort.on('message', (m) => {
    if (m.t === 'call') {
      let msg
      try {
        msg = { t: 'done', id: m.id, result: dispatch(m.method, m.payload) }
      } catch (e) {
        // a Python exception that escaped the harness (a MemoryError while building the answer, a bug): reported, never thrown at the supervisor
        msg = { t: 'done', id: m.id, result: JSON.stringify({ harnessError: String(e && e.message ? e.message : e).slice(0, 2000) }) }
      }
      msg.mem = memory()
      post(msg)
    } else if (m.t === 'selfcheck' && workerData.testHooks) {
      // test hook: proves the host globals are gone from this scope
      post({ t: 'selfcheck', id: m.id, result: Object.fromEntries(STRIPPED.map((n) => [n, typeof globalThis[n]])) })
    }
  })
  post({ t: 'ready' })
}

start().catch((e) => post({ t: 'failed', message: String(e && e.stack ? e.stack : e) }))
