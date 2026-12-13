// routes: decide which URL goes to which controller
const express = require('express')
const { createAuthController } = require('../controllers/authController')

const createAuthRoutes = (options, requireAuth) => {
  const { googleSignIn, getMe, signOut, getConfig } = createAuthController(options)
  const router = express.Router()

  // public: the frontend reads this before it knows whether anyone is signed in
  router.get('/config', getConfig)
  // only /me is guarded: sign-in can't require a session, and sign-out must work even with an expired one
  router.post('/google', googleSignIn)
  router.get('/me', requireAuth, getMe)
  router.post('/signout', signOut)

  return router
}

module.exports = createAuthRoutes
