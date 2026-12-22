'use strict'
// Why this file exists: which URL goes to which handler for Submit for LLD. Mounted by app.js under /v1/me:
//   POST /v1/me/problems/:slug/lld/gate                 may this drawing be judged? { drawing } -> 200 { open } (queues and counts nothing)
//   POST /v1/me/problems/:slug/lld/submissions          Submit for LLD: { drawing, names, files } -> 202 { submission }
//   GET  /v1/me/problems/:slug/lld/submissions/latest   the newest Submit, its result and the Solved mark
//   GET  /v1/me/problems/:slug/lld/submissions/:id      one Submit, polled until its status is done
//   GET  /v1/me/problems/:slug/lld/submissions          the reader's past Submits on the problem, newest first (at most the 20 kept)
const express = require('express')
const { noStore, createRequireOrigin, createWriteLimiter } = require('../../../middleware/writeGuards')
const limits = require('./limits')

// requireAuth is the app's own guard, passed in so there is one definition of "signed in"
function createLldSubmitRoutes({ clientOrigin, writeLimit }, requireAuth, controller) {
  const router = express.Router()
  // the same guard order as the other /v1/me routes; reads pass the Origin check and the write limiter
  const guards = [noStore, createRequireOrigin(clientOrigin), requireAuth, createWriteLimiter({ limit: writeLimit })]
  // the body is parsed only after sign-in, the Origin check and the problem check (app.js skips its parser for this path)
  router.post('/problems/:slug/lld/submissions', ...guards, controller.requireProblem, express.json({ limit: limits.BODY_LIMIT }), controller.postSubmission)
  // Why the app's default parser (100 KB) is enough: a drawing alone is a few KB
  router.post('/problems/:slug/lld/gate', ...guards, controller.requireProblem, controller.postGate)
  // Why `latest` before `:id`: otherwise it would be read as an id
  router.get('/problems/:slug/lld/submissions/latest', ...guards, controller.getLatest)
  router.get('/problems/:slug/lld/submissions/:id', ...guards, controller.getOne)
  router.get('/problems/:slug/lld/submissions', ...guards, controller.getList)
  return router
}

module.exports = { createLldSubmitRoutes }
