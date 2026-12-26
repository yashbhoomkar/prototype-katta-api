'use strict'
// Why this file exists: the thread one LLD job runs in (23 section 5): Pyodide, the reader's code and the LLD judge,
// inside the judge-runner process (no network, no secrets, read-only files). One job, then thrown away, so nothing a
// reader's code leaves in memory or in Python's state reaches another run.
// Why the whole judge and not only Python: the judge calls the runtime at every step, synchronously. The verdict is
// therefore formed in the reader's thread; the Python sandbox keeps the code away from it, and the API redacts and
// checks what comes back.
const { parentPort, workerData } = require('node:worker_threads')
const { installMemoryCap } = require('./memoryCap')
const { stripHostGlobals } = require('./globals')

// Why before anything that loads Pyodide: the maximum must be in place when its memory is made
const memory = installMemoryCap()
const post = parentPort.postMessage.bind(parentPort)

async function main() {
  const { getPythonRuntime } = require('../../env/pyodideNode')
  const { loadLatencyTable } = require('../../load/latencyTable')
  const { judgeJob } = require('./judge')
  // Why both before the strip: they read files and load modules
  const latency = loadLatencyTable()
  const runtime = await getPythonRuntime()
  // Why here: it reads files, which the strip below takes away
  if (workerData.job.language === 'cpp') require('../../env/foreignNode').enableForeign(runtime)
  if (!memory.capped) throw new Error('the memory limit is not in place')
  stripHostGlobals()
  memory.oom = false
  post({ t: 'ready' })
  const result = await judgeJob(workerData.job, { runtime, latency })
  post({ t: 'done', result, oom: memory.oom })
}

// Why only the error's name: its message or stack could hold the reader's code or a hidden input
main().catch((e) => post({ t: 'failed', name: String(e && e.name), oom: memory.oom }))
