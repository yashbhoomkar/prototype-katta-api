// routes: decide which URL goes to which controller
const express = require('express')
const { createMeController } = require('../controllers/meController')
const { createWorkspaceController } = require('../controllers/workspaceController')
const { createProgressController } = require('../controllers/progressController')
const { MAX_BODY_BYTES } = require('../models/Workspace')
const { noStore, createRequireOrigin, createWriteLimiter } = require('../middleware/writeGuards')

// every route here acts on the caller's own account, so every route carries the guards
const createMeRoutes = ({ cookieOptions, sessionSecret, clientOrigin, writeLimit, articleStore, problemStore }, requireAuth) => {
  // both stores are required: without them the first progress or workspace request would die with a TypeError (a 500 on a user's
  // request), so a wiring mistake is made to fail when the app is built, at startup or in a test
  if (!articleStore || !problemStore) throw new Error('createMeRoutes needs articleStore and problemStore')
  const { deleteMe } = createMeController({ cookieOptions, sessionSecret })
  const { requireProblem, requireSlugShape, getWorkspace, putWorkspace, deleteWorkspace } = createWorkspaceController(problemStore)
  const { getProgress, getProblemStatus, putArticle, putProblem, deleteProgress } = createProgressController({ articleStore, problemStore })
  const router = express.Router()

  // order matters: no-store first so even refusals are uncacheable; origin before auth because it is a free header
  // compare (a forged cross-site write never costs a session lookup); the limiter after auth because it keys on the user
  // the guards are passed to each defined route, not mounted with router.use, so a path that is not a route falls through to the
  // app's JSON 404 instead of answering 401 or 403 (which would hide a typo and wrongly suggest the path exists)
  const guards = [noStore, createRequireOrigin(clientOrigin), requireAuth, createWriteLimiter({ limit: writeLimit })]

  router.delete('/', ...guards, deleteMe)

  router.get('/progress', ...guards, getProgress)
  // the problem page's single tick, so it needs one small read instead of the whole progress map
  router.get('/progress/problems/:slug', ...guards, getProblemStatus)
  // the literal kinds come before the generic delete so each has its own status rules
  router.put('/progress/articles/:slug', ...guards, putArticle)
  router.put('/progress/problems/:slug', ...guards, putProblem)
  router.delete('/progress/:kind/:slug', ...guards, deleteProgress)

  // a workspace holds a design of up to 200 KB plus an answer of up to 50,000 characters, so this route alone accepts a bigger body
  // than the 100 KB default; the limit is computed from those constants (see MAX_BODY_BYTES) so it can't fall behind them
  // it is a route-level parser so it only runs after sign-in, the Origin check and the slug check, and app.js skips the default parser for this path
  const workspaceJson = express.json({ limit: MAX_BODY_BYTES })
  router.get('/problems/:slug/workspace', ...guards, requireProblem, getWorkspace)
  router.put('/problems/:slug/workspace', ...guards, requireProblem, workspaceJson, putWorkspace)
  // delete needs only a slug-shaped name, not a current problem: a reader must be able to remove the saved work for a problem
  // that was later removed from the content, or that data could never be deleted (account deletion is the only other way)
  router.delete('/problems/:slug/workspace', ...guards, requireSlugShape, deleteWorkspace)

  return router
}

module.exports = createMeRoutes
