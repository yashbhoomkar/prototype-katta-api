'use strict'
// Why this file exists: what one LLD job does, apart from the thread it does it in, so the runner's worker and the
// calibrate command's Node path run the same code and can be compared field by field. Pure: the job holds the problem's
// files; nothing here reads content, a database or the environment.
const { prepareSuite } = require('../../runner/suite')
const { judgeDesign } = require('../../runner/runner')
const { redactResult } = require('../redact')

// job: { data: { problem, lld, visible, hidden, model }, canvas, files, language?, programs? }. Returns the redacted LldResult.
// Why redacted here: hidden requests, values and traces then never leave the worker.
async function judgeJob(job, { runtime, latency }) {
  const suite = prepareSuite(job.data)
  if (suite.errors.length) throw new Error('the problem files cannot be judged')
  const result = await judgeDesign({
    canvas: job.canvas, files: job.files, language: job.language, programs: job.programs, suite: { ...suite, problem: job.data.problem }, runtime, latency, include: 'all',
  })
  return redactResult(result)
}

module.exports = { judgeJob }
