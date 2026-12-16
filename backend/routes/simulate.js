// routes: decide which URL goes to which controller
const express = require('express')
const { createSimulateController } = require('../controllers/simulateController')
const { CANVAS_BODY_LIMIT } = require('../models/Workspace')
const { noStore } = require('../middleware/writeGuards')
const { createIpLimiter } = require('../middleware/rateLimit')

// public on purpose: a signed-out reader can run a design too, and a run sends no cookie, reads no account and changes nothing,
// so there is no Origin check and no sign-in (CORS still decides which sites a browser lets read the answer)
const createSimulateRoutes = ({ lookup, limit }) => {
  const { postSimulate } = createSimulateController(lookup)
  const router = express.Router()
  // order matters: no-store first so even the 429 is uncacheable; the limiter before the body parser so a flood costs a counter
  // bump, not up to 64 KB of JSON parsing; the parser is the canvas save's own limit, so a run can never cost more than a save
  // (app.js skips its default parser for this path, which would otherwise answer 413 above 100 KB first)
  router.post('/', noStore, createIpLimiter({ limit }), express.json({ limit: CANVAS_BODY_LIMIT }), postSimulate)
  return router
}

module.exports = createSimulateRoutes
