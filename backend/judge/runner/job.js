'use strict'
// One job on the judge-runner. Used by judge/runner/server.js for each request from the API and by judge2's LLD calibration.
// The LLD judge (judge2/lld) is the only judge with jobs here: it starts its own fresh worker and backstop for each.
const { runLldJob, isLldJob } = require('../../judge2/lld/submit/runner/job')

// Why anything else is answered and not thrown: a job of an older API (mid-deploy) must get an answer, so its caller does not wait out a lease.
// options: { backstopMs, signal } (signal frees the slot at once when the caller goes away).
const runJob = async (job, options = {}) => (isLldJob(job) ? runLldJob(job, options) : { stage: 'bad_job' })

module.exports = { runJob }
