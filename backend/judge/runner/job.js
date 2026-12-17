'use strict'
// Why this file exists: one judge job from start to finish on the runner: take a fresh worker, run the 30 s backstop
// (JUDGE.md 5.3, 6.1), judge, and always throw the worker away.
const C = require('../core/constants')
const { judgeSubmission } = require('../core/submission')

// job: { files, parts, scenarios, contract?, options? } for step 1 (the API's { canvas, files, judge } shape comes in step 4)
const validJob = (job) => job && typeof job === 'object' && job.files && typeof job.files === 'object' && Array.isArray(job.parts) && Array.isArray(job.scenarios)

// signal: an AbortSignal, so a caller that went away frees the slot at once
const runJob = async (pool, job, { backstopMs = C.BACKSTOP_MS, signal } = {}) => {
  if (!validJob(job)) return { stage: 'bad_job' }
  const host = await pool.acquire()
  // JUDGE.md 5.3: 30 s of wall clock per submission, for what the counts cannot see; started when the worker is ready, so waiting for Pyodide never counts
  const timer = setTimeout(() => host.terminate('timeout'), backstopMs)
  const onAbort = () => host.terminate('aborted')
  if (signal) {
    if (signal.aborted) onAbort()
    else signal.addEventListener('abort', onAbort, { once: true })
  }
  const started = Date.now()
  try {
    const result = await judgeSubmission(host, job)
    result.ms = Date.now() - started // for us only; never shown to a reader (JUDGE.md 9.2)
    return result
  } finally {
    clearTimeout(timer)
    if (signal) signal.removeEventListener('abort', onAbort)
    pool.release(host)
  }
}

module.exports = { runJob }
