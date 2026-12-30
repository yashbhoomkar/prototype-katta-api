// engine: the new judge's routes. Public, as Run is: sign-in is off on syscode and a run stores nothing about its reader
// the judge itself listens on this machine only and takes drawings only (Tech-Katta-Org/judge-engine, `serve --drawings-only`)
const express = require('express')
const { noStore, createRequireOrigin } = require('../middleware/writeGuards')
const { createIpLimiter } = require('../middleware/rateLimit')
const { createRuns, askJudge, CHECK_TIMEOUT_MS } = require('./runs')

// a problem's folder name in the judge's repo
const PROBLEM = /^[a-z][a-z0-9-]{0,40}$/

const isObject = (value) => value !== null && typeof value === 'object' && !Array.isArray(value)

const TEN_MINUTES = 10 * 60 * 1000

// the submission the judge takes, or null for a body that is none
// app.js has read the body, 100 KB at most; the judge checks the drawing itself and says in words what is wrong with it
const submissionOf = (body, settings = {}) => {
  const { problem, version, drawing } = isObject(body) ? body : {}
  if (typeof problem !== 'string' || !PROBLEM.test(problem) || !Number.isInteger(version) || version < 1 || !isObject(drawing)) return null
  return { problem, version, cloud: 'aws', settings, files: null, drawing }
}

const createEngineRoutes = ({ runs, clientOrigin, runLimit = 10, quickLimit = 40, checkLimit = 90, lookLimit = 120 }) => {
  const router = express.Router()
  router.use(noStore)
  // a run costs about a minute of the only processor, so a few every ten minutes for one address
  // a quick one plays only the tests in which nothing breaks: seconds, so a reader who is still trying gets more of them
  const full = createIpLimiter({ limit: runLimit, windowMs: TEN_MINUTES })
  const quick = createIpLimiter({ limit: quickLimit, windowMs: TEN_MINUTES })
  router.post('/runs', createRequireOrigin(clientOrigin), (req, res, next) => (req.body?.quick === true ? quick : full)(req, res, next), (req, res) => {
    const submission = submissionOf(req.body, req.body?.quick === true ? { quick: true } : {})
    if (!submission) return res.status(400).json({ error: 'bad_run' })
    const id = runs.add(submission)
    if (!id) return res.status(503).set('Retry-After', '60').json({ error: 'busy' })
    res.status(202).json({ id })
  })
  // asked while the reader writes, so that a mistake is underlined and costs no run
  router.post('/check', createRequireOrigin(clientOrigin), createIpLimiter({ limit: checkLimit }), async (req, res) => {
    const submission = submissionOf(req.body)
    if (!submission) return res.status(400).json({ error: 'bad_run' })
    try {
      const { problems } = await runs.check(submission)
      res.json({ problems })
    } catch {
      res.status(503).json({ error: 'no_judge' })
    }
  })
  router.get('/runs/:id', createIpLimiter({ limit: lookLimit }), (req, res) => {
    const run = runs.look(req.params.id)
    if (!run) return res.status(404).json({ error: 'unknown_run' })
    res.json(run)
  })
  return router
}

// null when the server has no judge: then the routes don't exist
const createEngine = ({ ENGINE_URL: url, ENGINE_KEY: key }) => (url && key ? createRuns({ judge: askJudge({ url, key }), check: askJudge({ url, key, path: '/check', timeoutMs: CHECK_TIMEOUT_MS }) }) : null)

module.exports = { createEngineRoutes, createEngine }
