'use strict'
// Why this file exists: the supervisor side of one worker. It is the "host" the engine talks to (the same interface
// as the in-process host of core/pyinit.js), and it answers the worker's bridge messages by calling the engine,
// synchronously, through the shared buffer (JUDGE.md 6.1).
const path = require('node:path')
const { Worker } = require('node:worker_threads')
const C = require('../core/constants')

const PYODIDE_DIR = path.join(__dirname, '..', '..', 'node_modules', 'pyodide')
// 16 MB for one answer: a find() that returns a very large list is cut off with an error, never with a hang
const ANSWER_BYTES = 16 * 1024 * 1024

// thrown into the engine's pending call when the worker is gone: the engine must stop and say why
class HostGone extends Error {
  constructor(reason) {
    super(`the judge worker ended: ${reason}`)
    this.hostGone = true
    this.reason = reason
  }
}

const encoder = new TextEncoder()
const TOO_LARGE = '{"e":{"cls":"KattaError","msg":"the answer is too large to send to your code (more than 16 MB)"}}'

class WorkerHost {
  constructor({ pyodideDir = PYODIDE_DIR, testHooks = false, jsHeapMb = 512 } = {}) {
    this.sab = new SharedArrayBuffer(8 + ANSWER_BYTES)
    this.ctrl = new Int32Array(this.sab, 0, 2)
    this.data = new Uint8Array(this.sab, 8)
    this.engine = null
    this.pending = new Map()
    this.nextId = 1
    this.gone = null
    this.worker = new Worker(path.join(__dirname, 'worker.js'), {
      workerData: { sab: this.sab, pyodideDir, testHooks },
      // JUDGE.md 6.1: an empty environment (no secret could be in it anyway) and a cap on the worker's JavaScript heap
      env: {},
      resourceLimits: { maxOldGenerationSizeMb: jsHeapMb, maxYoungGenerationSizeMb: 64 }
    })
    this.ready = new Promise((resolve, reject) => {
      this.onReady = resolve
      this.onFailed = reject
    })
    this.ready.catch(() => {}) // a worker that never got ready is reported through ready; do not also crash the process
    this.worker.on('message', (m) => this.onMessage(m))
    this.worker.on('error', (e) => this.end(e && e.code === 'ERR_WORKER_OUT_OF_MEMORY' ? 'js_memory' : 'crash'))
    this.worker.on('exit', () => this.end('crash'))
  }

  attach(engine) {
    this.engine = engine
  }

  onMessage(m) {
    if (m.t === 'bridge') return this.answerBridge(m.body)
    if (m.t === 'ready') return this.onReady()
    if (m.t === 'failed') return this.onFailed(new Error(m.message))
    const p = this.pending.get(m.id)
    if (!p) return
    this.pending.delete(m.id)
    if (m.t === 'selfcheck') return p.resolve(m.result)
    p.resolve({ result: JSON.parse(m.result), mem: m.mem })
  }

  // The worker is blocked in Atomics.wait while this runs. The answer is always written, so the worker can never hang on the supervisor.
  answerBridge(body) {
    let answer
    try {
      answer = this.engine ? this.engine.handle(body) : '{"e":{"cls":"_Abort"}}'
    } catch (e) {
      answer = '{"e":{"cls":"_Abort"}}'
    }
    let bytes = encoder.encode(answer)
    if (bytes.length > ANSWER_BYTES) bytes = encoder.encode(TOO_LARGE)
    this.data.set(bytes)
    Atomics.store(this.ctrl, 1, bytes.length)
    Atomics.store(this.ctrl, 0, 1)
    Atomics.notify(this.ctrl, 0)
  }

  // method and payload as in core/pyinit.js; resolves { result, mem } (mem: the worker's memory report)
  call(method, payload) {
    if (this.gone) return Promise.reject(new HostGone(this.gone))
    return new Promise((resolve, reject) => {
      const id = this.nextId++
      this.pending.set(id, { resolve, reject })
      this.worker.postMessage({ t: 'call', id, method, payload: JSON.stringify(payload) })
    })
  }

  // test hook: the typeof of every stripped host global, as the worker sees them
  selfCheck() {
    return new Promise((resolve, reject) => {
      const id = this.nextId++
      this.pending.set(id, { resolve, reject })
      this.worker.postMessage({ t: 'selfcheck', id })
    })
  }

  // ends the worker for a reason the engine's caller will see ("timeout" for the backstop of JUDGE.md 5.3)
  terminate(reason = 'terminated') {
    if (!this.gone) this.gone = reason
    this.worker.terminate()
  }

  end(reason) {
    if (!this.gone) this.gone = reason
    for (const p of this.pending.values()) p.reject(new HostGone(this.gone))
    this.pending.clear()
    this.onFailed(new HostGone(this.gone))
  }
}

module.exports = { WorkerHost, HostGone, ANSWER_BYTES, PYODIDE_DIR }
