// routes: decide which URL goes to which controller
const express = require('express')
const { createAuthController } = require('../controllers/authController')

const createAuthRoutes = (options, requireAuth) => {
  const { googleSignIn, getMe, signOut } = createAuthController(options)
  const router = express.Router()

  router.post('/google', googleSignIn)
  router.get('/me', requireAuth, getMe)
  router.post('/signout', signOut)

  return router
}

module.exports = createAuthRoutes
