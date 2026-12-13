// routes: decide which URL goes to which controller
const express = require('express')
const { createArticleController } = require('../controllers/articleController')

// guards are injected so the same routes serve both the open and the sign-in-required setups
const createArticleRoutes = (store, guards = []) => {
  // any guard means the content is gated, so the controller switches its caching to private
  const { getArticles, getArticle } = createArticleController(store, guards.length > 0)
  const router = express.Router()

  // guards run first so gated articles never reach the controller unauthenticated
  guards.forEach((guard) => router.use(guard))
  // keep the fixed list route ahead of /:slug so a future literal path can never be captured as a slug
  router.get('/', getArticles)
  router.get('/:slug', getArticle)

  return router
}

module.exports = createArticleRoutes
