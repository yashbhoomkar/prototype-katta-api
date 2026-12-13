// routes: decide which URL goes to which controller
const express = require('express')
const { createArticleController } = require('../controllers/articleController')

// guards (like requireAuth) run before the controller when given
const createArticleRoutes = (store, guards = []) => {
  const { getArticles, getArticle } = createArticleController(store, guards.length > 0)
  const router = express.Router()

  guards.forEach((guard) => router.use(guard))
  router.get('/', getArticles)
  router.get('/:slug', getArticle)

  return router
}

module.exports = createArticleRoutes
