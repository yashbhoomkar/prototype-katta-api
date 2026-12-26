'use strict'
// Why this file exists: the supervisor side of one LLD job on the judge-runner (judge/runner/job.js hands it over by
// `kind`): a fresh worker, a wall-clock backstop, abort, and the worker always thrown away. It runs no reader code itself.
const path = require('node:path')
const { Worker } = require('node:worker_threads')
const limits = require('../limits')

const WORKER = path.join(__dirname, 'worker.js')
// Why 512 MB: room for the worker's JavaScript heap; traces live there
const JS_HEAP_MB = 512

const isObject = (v) => v !== null && typeof v === 'object' && !Array.isArray(v)
const isLldJob = (job) => isObject(job) && job.kind === 'lld'
const validLldJob = (job) => isLldJob(job) && isObject(job.data) && isObject(job.data.problem) && isObject(job.data.lld) &&
  isObject(job.canvas) && isObject(job.files) &&
  // Why checked: a job for a language this release does not know must fail loudly, not be judged as Python
  (job.language === undefined || job.language === 'python' || (job.language === 'cpp' && isObject(job.programs)))

// Why a whole result and not only a word: the reader's screen reads one shape for every verdict
const limitResult = (verdict) => ({ verdict, stage: 'limit', testsVersion: null, results: [], endpoints: {}, parts: {}, errors: [] })
// Why `stage` and no verdict: the API retries it once and then says Judge Error, never a pass
const FAILED = Object.freeze({ stage: 'judge_error' })

// job: { kind: 'lld', data, canvas, files, language?, programs? }. Resolves with the redacted LldResult, or { stage: 'bad_job' | 'judge_error' }.
// signal: an AbortSignal, so a caller that went away frees the runner at once.
function runLldJob(job, { backstopMs = limits.BACKSTOP_MS, loadMs = limits.LOAD_BACKSTOP_MS, signal, workerFile = WORKER } = {}) {
  if (!validLldJob(job)) return Promise.resolve({ stage: 'bad_job' })
  if (signal && signal.aborted) return Promise.resolve(FAILED)
  return new Promise((resolve) => {
    let worker
    try {
      worker = new Worker(workerFile, {
        workerData: { job },
        // Why empty: no setting or secret of the runner's process is visible in the thread that runs reader code
        env: {},
        resourceLimits: { maxOldGenerationSizeMb: JS_HEAP_MB, maxYoungGenerationSizeMb: 64 },
        // Why piped and never read: nothing printed in the worker reaches the server's journal
        stdout: true,
        stderr: true,
      })
    } catch {
      return resolve(FAILED)
    }
    let settled = false
    let timer
    const done = (result) => {
      if (settled) return
      settled = true
      clearTimeout(timer)
      if (signal) signal.removeEventListener('abort', onAbort)
      // Why awaited before answering: the runner says it is free only once the old thread and its memory are gone
      worker.terminate().then(() => resolve(result), () => resolve(result))
    }
    const onAbort = () => done(FAILED)
    if (signal) signal.addEventListener('abort', onAbort, { once: true })
    // Why two timers: loading Pyodide is the judge's time (a failure of ours); after 'ready' it is the reader's
    timer = setTimeout(() => done(FAILED), loadMs)
    worker.on('message', (m) => {
      if (m.t === 'ready') {
        clearTimeout(timer)
        timer = setTimeout(() => done(limitResult('Time Limit Exceeded')), backstopMs)
      } else if (m.t === 'done') {
        done(m.oom ? limitResult('Memory Limit Exceeded') : m.result || FAILED)
      } else if (m.t === 'failed') {
        done(m.oom ? limitResult('Memory Limit Exceeded') : FAILED)
      }
    })
    worker.on('error', (e) => done(e && e.code === 'ERR_WORKER_OUT_OF_MEMORY' ? limitResult('Memory Limit Exceeded') : FAILED))
    worker.on('exit', () => done(FAILED))
  })
}

module.exports = { runLldJob, isLldJob }
