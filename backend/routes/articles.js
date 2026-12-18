// routes: decide which URL goes to which controller
const express = require('express')
const { createArticleController } = require('../controllers/articleController')

// `identify` is the optional-auth middleware (sets req.user for a signed-in reader, never refuses); when it is given, paid articles are
// gated, so the same routes serve both the open setup (no identify) and the sign-in-required one
const createArticleRoutes = (store, identify = null) => {
  const { getArticles, getArticle } = createArticleController(store, Boolean(identify))
  const router = express.Router()

  // identify runs first so the article handler knows who is asking; it does not refuse, so the list stays public
  if (identify) router.use(identify)
  // keep the fixed list route ahead of /:slug so a future literal path can never be captured as a slug
  router.get('/', getArticles)
  router.get('/:slug', getArticle)

  return router
}

module.exports = createArticleRoutes
