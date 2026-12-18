// routes: decide which URL goes to which controller
const express = require('express')
const { createProblemController } = require('../controllers/problemController')

// no guards on the problem and its judge: the site is free, so anyone can read problems without signing in; only the solution needs sign-in
// requireAuth is the app's one session guard; solutionStore is the loaded solution files (without it, as in older tests, the route answers 404)
const createProblemRoutes = (store, judgeStore, stats, solutionStore, requireAuth) => {
  const { getProblems, getProblem, getJudge, getSolution } = createProblemController(store, judgeStore, stats, solutionStore)
  const router = express.Router()

  // keep the fixed list route ahead of /:slug so a future literal path can never be captured as a slug
  router.get('/', getProblems)
  router.get('/:slug', getProblem)
  // the judge is part of the problem's page data but its own route, so the problem response stays small and the judge is cached on its own ETag
  router.get('/:slug/judge', getJudge)
  // signed in first, so a signed-out request learns nothing about which slugs have a solution (401 either way)
  router.get('/:slug/solution', requireAuth, getSolution)

  return router
}

module.exports = createProblemRoutes
