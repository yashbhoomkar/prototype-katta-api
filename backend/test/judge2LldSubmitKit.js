// What the LLD Submit tests share: the URL shortener's problem data, a design as a job, and a result as the judge would
// give it, so most route tests need no Python at all.
const { createLldProblems } = require('../judge2/lld/submit/problems')
const { design } = require('./judge2LldDesignKit')

const SLUG = 'url-shortener'
const PROBLEM = createLldProblems().load(SLUG)

// the job the queue would send for one calibration design
const jobFor = (name, edit) => ({ kind: 'lld', data: PROBLEM.data, ...design(name, edit) })

// The body of a Submit for one calibration design. Why: the route takes the drawing and each part's file name and builds the canvas itself; these
// designs name their parts by their files, so each part is its own name
const bodyOf = ({ canvas, files }) => ({ drawing: canvas, names: Object.fromEntries(canvas.parts.filter((p) => p.kind !== 'client').map((p) => [p.id, p.id])), files })

// A whole result as a worker returns it: every test of the problem, all passing, unless `patch` changes one by index
const result = ({ verdict = 'Accepted', stage = null, patch = {} } = {}) => ({
  verdict, stage, testsVersion: PROBLEM.testsVersion, errors: [], endpoints: {}, parts: {},
  results: PROBLEM.testIds.map((id, i) => ({ id, title: `t${i}`, layer: 'L-G', visibility: 'hidden', status: 'pass', ...patch[i] })),
})

module.exports = { SLUG, PROBLEM, design, jobFor, bodyOf, result }
