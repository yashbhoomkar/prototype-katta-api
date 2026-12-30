// engine: the new judge's routes. Public, as Run is: sign-in is off on syscode and a run stores nothing about its reader
// the judge itself listens on this machine only and takes drawings only (Tech-Katta-Org/judge-engine, `serve --drawings-only`)
const express = require('express')
const { noStore, createRequireOrigin } = require('../middleware/writeGuards')
const { createIpLimiter } = require('../middleware/rateLimit')
const { createRuns, askJudge } = require('./runs')

// a problem's folder name in the judge's repo
const PROBLEM = /^[a-z][a-z0-9-]{0,40}$/

const isObject = (value) => value !== null && typeof value === 'object' && !Array.isArray(value)

const createEngineRoutes = ({ runs, clientOrigin, runLimit = 10, lookLimit = 120 }) => {
  const router = express.Router()
  router.use(noStore)
  // a run costs about a minute of the only processor, so a few every ten minutes for one address
  router.post('/runs', createRequireOrigin(clientOrigin), createIpLimiter({ limit: runLimit, windowMs: 10 * 60 * 1000 }), (req, res) => {
    const { problem, version, drawing } = isObject(req.body) ? req.body : {}
    // app.js has read the body, 100 KB at most; the judge checks the drawing itself and says in words what is wrong with it
    if (typeof problem !== 'string' || !PROBLEM.test(problem) || !Number.isInteger(version) || version < 1 || !isObject(drawing)) return res.status(400).json({ error: 'bad_run' })
    const id = runs.add({ problem, version, cloud: 'aws', settings: {}, files: null, drawing })
    if (!id) return res.status(503).set('Retry-After', '60').json({ error: 'busy' })
    res.status(202).json({ id })
  })
  router.get('/runs/:id', createIpLimiter({ limit: lookLimit }), (req, res) => {
    const run = runs.look(req.params.id)
    if (!run) return res.status(404).json({ error: 'unknown_run' })
    res.json(run)
  })
  return router
}

// null when the server has no judge: then the routes don't exist
const createEngine = ({ ENGINE_URL: url, ENGINE_KEY: key }) => (url && key ? createRuns({ judge: askJudge({ url, key }) }) : null)

module.exports = { createEngineRoutes, createEngine }
