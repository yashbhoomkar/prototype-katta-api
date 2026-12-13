// routes: decide which URL goes to which controller
const express = require('express')
const { createSiteController } = require('../controllers/siteController')

// no guards: the frontend needs this before it knows whether anyone is signed in
const createSiteRoutes = (siteStore) => {
  const { getSite } = createSiteController(siteStore)
  const router = express.Router()
  router.get('/', getSite)
  return router
}

module.exports = createSiteRoutes
