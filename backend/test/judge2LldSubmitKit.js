// What the LLD Submit tests share: the URL shortener's problem data, a design as a job, and a result as the judge would
// give it, so most route tests need no Python at all.
const { createLldProblems } = require('../judge2/lld/submit/problems')
const { design } = require('./judge2LldDesignKit')

const SLUG = 'url-shortener'
const PROBLEM = createLldProblems().load(SLUG)

// the job the queue would send for one calibration design
const jobFor = (name, edit) => ({ kind: 'lld', data: PROBLEM.data, ...design(name, edit) })

// A whole result as a worker returns it: every test of the problem, all passing, unless `patch` changes one by index
const result = ({ verdict = 'Accepted', stage = null, patch = {} } = {}) => ({
  verdict, stage, testsVersion: PROBLEM.testsVersion, errors: [], endpoints: {}, parts: {},
  results: PROBLEM.testIds.map((id, i) => ({ id, title: `t${i}`, layer: 'L-G', visibility: 'hidden', status: 'pass', ...patch[i] })),
})

module.exports = { SLUG, PROBLEM, design, jobFor, result }
