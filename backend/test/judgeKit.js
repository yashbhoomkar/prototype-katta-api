// test helpers for the judge: one Pyodide per test file (it takes about 2 s to load), and small ways to run reader code
// Why this file exists: the judge tests run reader code many times, and loading Pyodide per test would make the suite
// minutes long; every test file loads it once here and every test runs in a fresh world anyway (JUDGE.md 5.3).
const path = require('path')
const { pathToFileURL } = require('url')
const { createInProcessHost, PYODIDE_OPTIONS } = require('../judge/core/pyinit')
const { judgeSubmission } = require('../judge/core/submission')

const PYODIDE_DIR = path.join(__dirname, '..', 'node_modules', 'pyodide')

let hostPromise = null

// the one in-process host of this test file
const getHost = () => {
  if (!hostPromise) {
    hostPromise = import(pathToFileURL(path.join(PYODIDE_DIR, 'pyodide.mjs')).href).then(async ({ loadPyodide }) => {
      const py = await loadPyodide({ indexURL: PYODIDE_DIR + path.sep, ...PYODIDE_OPTIONS })
      return createInProcessHost(py)
    })
  }
  return hostPromise
}

// a judge job over the given files; parts default to one service called after each file that is not a store/cache/topic
const judge = async (job) => judgeSubmission(await getHost(), job)

// Runs the functions of one service file in order and returns the step results. calls: [['fn', arg, ...], ...] or step objects
// A file or a step that fails to compile or load is returned as the whole result, so a test can look at the error.
const runService = async (source, calls, { extraFiles = {}, parts = [], options, contract } = {}) => {
  const files = { 'svc.py': source, ...extraFiles }
  const allParts = [{ name: 'svc', kind: 'service' }, ...parts]
  const scenarios = [{ id: 's', steps: calls.map((c) => (Array.isArray(c) ? { call: c[0], args: c.slice(1) } : c)) }]
  const r = await judge({ files, parts: allParts, scenarios, options, contract })
  if (r.stage === 'compile') return r
  return r.scenarios[0]
}

// what the first failing step says, or the value of the last step: the shortest way for a test to see "what happened"
const outcome = (scenario) => {
  if (scenario.stage === 'compile') return { compileErrors: scenario.errors }
  const bad = scenario.steps.find((s) => !s.ok)
  if (scenario.status === 'setup_error') return { setup: scenario.error }
  return bad ? { error: bad.error, status: scenario.status } : { value: scenario.steps[scenario.steps.length - 1].value }
}

module.exports = { getHost, judge, runService, outcome, PYODIDE_DIR }
