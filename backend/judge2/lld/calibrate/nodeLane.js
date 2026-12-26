'use strict'
// Why this file exists: the "Pyodide in Node" side of calibration in its own thread, so designs can be judged side by
// side (judging is synchronous). One interpreter serves all of a lane's designs, unlike the runner's fresh worker, so
// comparing the two also shows that nothing carries over between runs.
const { parentPort } = require('node:worker_threads')
const { getPythonRuntime } = require('../env/pyodideNode')
const { loadLatencyTable } = require('../load/latencyTable')
const { judgeJob } = require('../submit/runner/judge')

const { enableForeign } = require('../env/foreignNode')

const latency = loadLatencyTable()

parentPort.on('message', async (job) => {
  try {
    const runtime = await getPythonRuntime()
    if (job.language === 'cpp') enableForeign(runtime)
    parentPort.postMessage({ result: await judgeJob(job, { runtime, latency }) })
  } catch (err) {
    // Why the message here and not in the runner: the calibration judges our own designs, and the author needs the reason
    parentPort.postMessage({ error: String(err && err.stack) })
  }
})
