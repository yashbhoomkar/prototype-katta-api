// routes: decide which URL goes to which controller
const express = require('express')
const { createMeController } = require('../controllers/meController')
const { createWorkspaceController } = require('../controllers/workspaceController')
const { createProgressController } = require('../controllers/progressController')
const { noStore, createRequireOrigin, createWriteLimiter } = require('../middleware/writeGuards')

// every route here acts on the caller's own account, so the whole router is guarded
const createMeRoutes = ({ cookieOptions, sessionSecret, clientOrigin, writeLimit, articleStore, problemStore }, requireAuth) => {
  const { deleteMe } = createMeController({ cookieOptions, sessionSecret })
  const { requireProblem, getWorkspace, putWorkspace, deleteWorkspace } = createWorkspaceController(problemStore)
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

  // a workspace holds a design of up to 200 KB, so this route alone accepts a bigger body than the 100 KB default
  // (about 300 KB: that design, a 50,000-character answer and JSON escaping); it is a route-level parser so it only runs
  // after sign-in, the Origin check and the slug check, and app.js skips the default parser for this path
  const workspaceJson = express.json({ limit: '300kb' })
  router.get('/problems/:slug/workspace', requireProblem, getWorkspace)
  router.put('/problems/:slug/workspace', requireProblem, workspaceJson, putWorkspace)
  router.delete('/problems/:slug/workspace', requireProblem, deleteWorkspace)

  return router
}

module.exports = createMeRoutes
