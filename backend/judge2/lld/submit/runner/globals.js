'use strict'
// Why this file exists: a second lock on the sandbox's door, as judge/runner/worker.js has: the host objects that reach
// the network, other threads or the process are removed from the worker's global scope once Pyodide is loaded, so code
// that got past the Python import rules into JavaScript does not find them lying around. The real boundary stays the
// operating system (ops/judge-runner@.service). `Buffer` stays: the judge's own loaders use it.
const STRIPPED = Object.freeze(['process', 'fetch', 'Headers', 'Request', 'Response', 'FormData', 'WebSocket', 'EventSource',
  'XMLHttpRequest', 'Worker', 'MessageChannel', 'MessagePort', 'MessageEvent', 'BroadcastChannel', 'navigator', 'Blob', 'File'])

function stripHostGlobals() {
  for (const name of STRIPPED) {
    try {
      delete globalThis[name]
      Object.defineProperty(globalThis, name, { value: undefined, writable: false, configurable: false })
    } catch {
      // already locked
    }
  }
}

module.exports = { stripHostGlobals, STRIPPED }
