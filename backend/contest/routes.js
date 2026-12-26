'use strict'
// Why this file exists: which URL goes to which handler for contests (the same split as judge2/hld/submit/routes.js). Mounted by app.js under
// /v1/contests:
//   GET  /                 the contests: times and state, no problem names
//   GET  /mine             the reader's own runs in all contests
//   GET  /:id              one contest, the reader's own runs, and from the start on the problems
//   POST /:id/join         take part, with a display name
//   POST /:id/virtual      after the end: a private run with its own clock
//   GET  /:id/ranking      the ranking, 50 per page
//   POST /:id/problems/:slug/hld, /lld        Submit in the contest (only with judges)
//   GET  /:id/problems/:slug/lld/:submission  the reader's own LLD Submit
const express = require('express')
const { noStore, createRequireOrigin, createWriteLimiter } = require('../middleware/writeGuards')

// requireAuth and optionalAuth are the app's own guards, so "signed in" has one definition
function createContestRoutes({ clientOrigin, writeLimit }, requireAuth, optionalAuth, controller, submit) {
  const router = express.Router()
  // first on every route: answers hold the reader's own state and a moving clock, so nothing may cache them, refusals included
  const open = [noStore, controller.stamp]
  // same order as the judges' Submit: the Origin check is a free header compare, so it runs before the session lookup; the limiter needs the user
  const write = [...open, createRequireOrigin(clientOrigin), requireAuth, createWriteLimiter({ limit: writeLimit })]
  // guards are given per route, so a path that is not a route falls through to the app's JSON 404
  router.get('/', ...open, controller.getList)
  // before /:id, which would take "mine" for a contest id; files.js refuses a contest of that name
  router.get('/mine', ...open, optionalAuth, controller.getMine)
  // the contest is checked before optionalAuth, so an unknown id costs no session lookup
  router.get('/:id', ...open, controller.requireContest, optionalAuth, controller.getContest)
  router.get('/:id/ranking', ...open, controller.requireContest, optionalAuth, controller.getRanking)
  router.post('/:id/join', ...write, controller.requireContest, controller.postJoin)
  router.post('/:id/virtual', ...write, controller.requireContest, controller.postVirtual)
  if (submit) {
    for (const half of ['hld', 'lld']) {
      // arrive first: the received time is taken before anything, the body included; the parser runs only for a Submit that can count
      router.post(`/:id/problems/:slug/${half}`, submit.arrive, ...write, controller.requireContest, submit.requirePlace(half),
        express.json({ limit: submit.bodyLimits[half] }), submit.post(half))
    }
    // the write guards let a GET through without the Origin check or the limit, as on the judge's own poll
    router.get('/:id/problems/:slug/lld/:submission', ...write, controller.requireContest, submit.getLld)
  }
  return router
}

module.exports = { createContestRoutes }
