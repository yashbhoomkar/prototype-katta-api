'use strict'
// One judge job on the runner (JUDGE.md 5.3, 6.1): take a fresh worker, race the 30 s backstop, judge, and always throw the worker away.
// Used by judge/runner/server.js for each request from the API.
const C = require('../core/constants')
const { judgeSubmission } = require('../core/submission')
const { judgeDesign } = require('../core/judge')
const { isObject } = require('../core/values')
// the new LLD judge's jobs (judge2/lld) run beside these, with their own fresh worker; only this hand-over is shared
const { runLldJob, isLldJob } = require('../../judge2/lld/submit/runner/job')

// job, the step 1 shape: { files, parts, scenarios, contract?, options? }: the runtime and its escape tests drive the engine directly with it
const validJob = (job) => job && typeof job === 'object' && job.files && typeof job.files === 'object' && Array.isArray(job.parts) && Array.isArray(job.scenarios)

// job, the API's shape (JUDGE.md 6.1, step 4): { mode, phase?, canvas, files, judge, lookup }. `lookup` is the components the canvas uses as [id, spec] pairs: a Map does not
// cross JSON, and the runner has no components file of its own (a read-only file system and no secrets), so the API sends just what this design needs
const validDesignJob = (job) =>
  isObject(job) && (job.mode === 'run' || job.mode === 'submit') && (job.phase === undefined || job.phase === 'hld' || job.phase === 'lld') && isObject(job.canvas) && isObject(job.files) && isObject(job.judge) && Array.isArray(job.lookup)

// Why propsByKey is rebuilt here: it is a Map (so a reader-chosen key like "constructor" cannot hit Object.prototype) and JSON cannot carry one; the rest of a
// spec is plain data, so the scale stage sees exactly what services/componentStore.js built
const toLookup = (pairs) => new Map(pairs.map(([id, spec]) => [id, { ...spec, propsByKey: new Map((spec.props || []).map((p) => [p.key, p])) }]))

// signal: an AbortSignal, so a caller that went away frees the slot at once
const runJob = async (pool, job, options = {}) => {
  // WHY before the defaults below: an LLD job has its own backstop and never takes a worker from this pool
  if (isLldJob(job)) return runLldJob(job, options)
  const { backstopMs = C.BACKSTOP_MS, signal } = options
  const design = validDesignJob(job)
  if (!design && !validJob(job)) return { stage: 'bad_job' }
  const host = await pool.acquire()
  // JUDGE.md 5.3: 30 s of wall clock per submission, for what the counts cannot see; started when the worker is ready, so waiting for Pyodide never counts
  const timer = setTimeout(() => host.terminate('timeout'), backstopMs)
  // the API closed its side (the run was cancelled, e.g. its reader's account was deleted), so the worker is stopped and the runner is free at once
  const onAbort = () => host.terminate('aborted')
  if (signal) {
    if (signal.aborted) onAbort()
    else signal.addEventListener('abort', onAbort, { once: true })
  }
  const started = Date.now()
  try {
    // a design job is judged by the same function as the browser's Run (JUDGE.md 5), in the mode the API asked for; the step 1 shape stays for the runtime tests
    const result = design
      ? await judgeDesign(host, { judge: job.judge, canvas: job.canvas, files: job.files, mode: job.mode, phase: job.phase, lookup: toLookup(job.lookup) })
      : await judgeSubmission(host, job)
    result.ms = Date.now() - started // for us only; never shown to a reader (JUDGE.md 9.2)
    return result
  } finally {
    clearTimeout(timer)
    if (signal) signal.removeEventListener('abort', onAbort)
    pool.release(host)
  }
}

module.exports = { runJob }
