'use strict'
// Why this file exists: the worker's WebAssembly memory is given the same maximum as the old judge's (JUDGE.md 6.1:
// a little above 256 MB), by the same method as judge/runner/worker.js: the maximum inside Pyodide's binary is lowered
// before it is compiled. Required by the worker only, and installed before Pyodide loads.
const C = require('../../../../judge/core/constants')
const { limitMemoryMax } = require('../../../../judge/runner/wasmLimits')

// capped: Pyodide's memory really got the maximum (the worker refuses to judge without it); oom: a growth was refused
function installMemoryCap() {
  const state = { capped: false, oom: false }
  const real = WebAssembly.instantiate
  WebAssembly.instantiate = function (source, imports) {
    const isBytes = source instanceof ArrayBuffer || ArrayBuffer.isView(source)
    // Why by size: only Pyodide's module is this large, and it is the only one that holds reader data
    if (isBytes && source.byteLength > 1e6) {
      source = limitMemoryMax(source, C.MEMORY_MAX_PAGES)
      state.capped = true
      const env = imports && imports.env
      if (env && typeof env.emscripten_resize_heap === 'function') {
        const resize = env.emscripten_resize_heap
        // Why recorded here, outside Python's reach: a program may catch its MemoryError, and it is still over the limit
        env.emscripten_resize_heap = (size) => {
          const ok = resize(size)
          if (!ok) state.oom = true
          return ok
        }
      }
    }
    return real.call(this, source, imports)
  }
  return state
}

module.exports = { installMemoryCap }
