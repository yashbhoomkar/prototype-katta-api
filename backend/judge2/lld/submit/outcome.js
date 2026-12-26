'use strict'
// Why this file exists: what a runner's answer means for a Submit. The answer comes from a process that ran a stranger's
// code, so it is redacted again here, and Accepted is believed only when it is whole: every test of the problem, in
// order, none failed. Anything else that is not a result is a judge failure.
const { redactResult } = require('./redact')

const PASSED = 'Accepted'

// Why the ids are compared one by one: a short, reordered or padded list is not the suite that was asked for
const whole = (result, testIds) => result.errors.length === 0 && result.results.length === testIds.length &&
  result.results.every((t, i) => t.id === testIds[i] && (t.status === 'pass' || t.status === 'skip')) &&
  result.results.some((t) => t.status === 'pass')

// raw: the worker's result. problem: what problems.load gave. -> { verdict, passed, result } or null (judge failure)
function outcomeOf(raw, problem) {
  const result = redactResult(raw)
  if (!result || result.verdict === 'Judge Error') return null
  const passed = result.verdict === PASSED
  if (passed && !whole(result, problem.testIds)) return null
  // Why from the API's copy: a run stopped by a limit has no version of its own
  result.testsVersion = problem.testsVersion
  return { verdict: result.verdict, passed, result }
}

// The result stored when the judge itself failed: a verdict, and nothing that could be read as a pass
const judgeError = (testsVersion) => ({
  verdict: 'Judge Error', passed: false,
  result: { verdict: 'Judge Error', stage: null, testsVersion, results: [], endpoints: {}, parts: {}, errors: [] },
})

// The result of a Submit whose C++ does not compile. Why the same shape as a Python file that does not build: the page draws
// one kind of result, and a contest counts both the same way
const compileError = (errors, testsVersion) => {
  const verdict = 'Compile Error'
  const result = redactResult({ verdict, stage: 'build', testsVersion, results: [], endpoints: {}, parts: {}, errors: errors.map((e) => ({ kind: 'cpp', verdict, ...e })) })
  return { verdict, passed: false, result }
}

module.exports = { outcomeOf, judgeError, compileError }
