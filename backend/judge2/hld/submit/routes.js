'use strict'
// Why this file exists: which URL goes to which handler for Submit for HLD (the same split as routes/me.js). Mounted by app.js under
// /v1/me, after the old routes, so the URLs read like the old judge's:
//   POST /v1/me/problems/:slug/hld/submissions          Submit for HLD: judges with every test, stores the result, writes the "HLD passed" record on Design Accepted
//   GET  /v1/me/problems/:slug/hld/submissions/latest   the reader's newest Submit on the problem and the "HLD done" mark
//   GET  /v1/me/problems/:slug/hld/submissions          the reader's past Submits on the problem, newest first (at most the 20 kept)
const express = require('express')
const { noStore, createRequireOrigin, createWriteLimiter } = require('../../../middleware/writeGuards')
const limits = require('./limits')

// requireAuth is the app's own guard (middleware/requireAuth.js), passed in so there is one definition of "signed in" and tests can share it
function createHldSubmitRoutes({ clientOrigin, writeLimit }, requireAuth, controller) {
  const router = express.Router()
  // Why the same guard order as /v1/me: no-store first so even refusals are uncacheable; the Origin check before auth because it is a free header
  // compare (a forged cross-site write costs no session lookup); a per-user write limiter after auth. Its counter is its own (a new limiter
  // instance), apart from the saves' and from the Submit quotas, which the controller keeps.
  // Guards are given to each route, not mounted with router.use, so a path that is not a route falls through to the app's JSON 404
  const guards = [noStore, createRequireOrigin(clientOrigin), requireAuth, createWriteLimiter({ limit: writeLimit })]
  // Why a route-level parser: it runs only after sign-in, the Origin check and the problem check, so a refused request never buffers a body;
  // app.js skips its default parser for this path (OWN_PARSER_PATH)
  router.post('/problems/:slug/hld/submissions', ...guards, controller.requireProblem, express.json({ limit: limits.BODY_LIMIT }), controller.postSubmission)
  router.get('/problems/:slug/hld/submissions/latest', ...guards, controller.getLatest)
  router.get('/problems/:slug/hld/submissions', ...guards, controller.getList)
  return router
}

module.exports = { createHldSubmitRoutes }
