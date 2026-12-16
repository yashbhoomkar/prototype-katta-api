// routes: decide which URL goes to which controller
const express = require('express')
const { createComponentController } = require('../controllers/componentController')

// no guards: the sidebar list is public, like the problems it is drawn for
const createComponentRoutes = (componentStore) => {
  const { getComponents } = createComponentController(componentStore)
  const router = express.Router()
  router.get('/', getComponents)
  return router
}

module.exports = createComponentRoutes
