// routes: decide which URL goes to which controller
const express = require('express')
const { createAuthController } = require('../controllers/authController')

const createAuthRoutes = (options, requireAuth) => {
  const { googleSignIn, getMe, signOut } = createAuthController(options)
  const router = express.Router()

  // only /me is guarded: sign-in can't require a session, and sign-out must work even with an expired one
  router.post('/google', googleSignIn)
  router.get('/me', requireAuth, getMe)
  router.post('/signout', signOut)

  return router
}

module.exports = createAuthRoutes
