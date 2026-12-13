// routes: decide which URL goes to which controller
const express = require('express')
const { createMeController } = require('../controllers/meController')

// every route here acts on the caller's own account, so the whole router is guarded
const createMeRoutes = (options, requireAuth) => {
  const { deleteMe } = createMeController(options)
  const router = express.Router()
  router.delete('/', requireAuth, deleteMe)
  return router
}

module.exports = createMeRoutes
