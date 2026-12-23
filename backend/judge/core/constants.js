'use strict'
// The memory limit of reader code on the judge-runner, read by judge2/lld/submit/runner/memoryCap.js.

// 256 MB of WebAssembly memory per submission.
const MEMORY_LIMIT_BYTES = 256 * 1024 * 1024
// WebAssembly memory is counted in 64 KiB pages. The maximum sits a little (4 MB) above the limit so that a
// program that really needs more than the limit is refused by the engine itself, and so that the high-water mark
// (which is what is judged) is always visibly past the limit when the engine had to refuse.
const WASM_PAGE_BYTES = 65536
const MEMORY_MAX_PAGES = MEMORY_LIMIT_BYTES / WASM_PAGE_BYTES + 64

module.exports = Object.freeze({ MEMORY_MAX_PAGES })
