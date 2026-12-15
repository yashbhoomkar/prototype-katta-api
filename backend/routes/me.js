// routes: decide which URL goes to which controller
const express = require('express')
const { createMeController } = require('../controllers/meController')
const { createWorkspaceController } = require('../controllers/workspaceController')
const { createProgressController } = require('../controllers/progressController')
const { MAX_BODY_BYTES } = require('../models/Workspace')
const { noStore, createRequireOrigin, createWriteLimiter } = require('../middleware/writeGuards')

// every route here acts on the caller's own account, so the whole router is guarded
const createMeRoutes = ({ cookieOptions, sessionSecret, clientOrigin, writeLimit, deleteSweepDelayMs, articleStore, problemStore }, requireAuth) => {
  const { deleteMe } = createMeController({ cookieOptions, sessionSecret, deleteSweepDelayMs })
  const { requireProblem, requireSlugShape, getWorkspace, putWorkspace, deleteWorkspace } = createWorkspaceController(problemStore)
  const { getProgress, putArticle, putProblem, deleteProgress } = createProgressController({ articleStore, problemStore })
  const router = express.Router()

  // order matters: no-store first so even refusals are uncacheable; origin before auth because it is a free header
  // compare (a forged cross-site write never costs a session lookup); the limiter after auth because it keys on the user
  router.use(noStore)
  router.use(createRequireOrigin(clientOrigin))
  router.use(requireAuth)
  router.use(createWriteLimiter({ limit: writeLimit }))

  router.delete('/', deleteMe)

  router.get('/progress', getProgress)
  // the literal kinds come before the generic delete so each has its own status rules
  router.put('/progress/articles/:slug', putArticle)
  router.put('/progress/problems/:slug', putProblem)
  router.delete('/progress/:kind/:slug', deleteProgress)

  // a workspace holds a design of up to 200 KB plus an answer of up to 50,000 characters, so this route alone accepts a bigger body
  // than the 100 KB default; the limit is computed from those constants (see MAX_BODY_BYTES) so it can't fall behind them
  // it is a route-level parser so it only runs after sign-in, the Origin check and the slug check, and app.js skips the default parser for this path
  const workspaceJson = express.json({ limit: MAX_BODY_BYTES })
  router.get('/problems/:slug/workspace', requireProblem, getWorkspace)
  router.put('/problems/:slug/workspace', requireProblem, workspaceJson, putWorkspace)
  // delete needs only a slug-shaped name, not a current problem: a reader must be able to remove the saved work for a problem
  // that was later removed from the content, or that data could never be deleted (account deletion is the only other way)
  router.delete('/problems/:slug/workspace', requireSlugShape, deleteWorkspace)

  return router
}

module.exports = createMeRoutes
