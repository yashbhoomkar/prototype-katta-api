// routes: decide which URL goes to which controller
const express = require('express')
const { createProblemController } = require('../controllers/problemController')

// no guards: the site is free, so anyone can read problems without signing in
const createProblemRoutes = (store, judgeStore, stats) => {
  const { getProblems, getProblem, getJudge } = createProblemController(store, judgeStore, stats)
  const router = express.Router()

  // keep the fixed list route ahead of /:slug so a future literal path can never be captured as a slug
  router.get('/', getProblems)
  router.get('/:slug', getProblem)
  // the judge is part of the problem's page data but its own route, so the problem response stays small and the judge is cached on its own ETag
  router.get('/:slug/judge', getJudge)

  return router
}

module.exports = createProblemRoutes
