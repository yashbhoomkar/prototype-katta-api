// routes: decide which URL goes to which controller
const express = require('express')
const { createAuthController } = require('../controllers/authController')
const { noStore, createRequireOrigin } = require('../middleware/writeGuards')

const createAuthRoutes = (options, requireAuth) => {
  const { googleSignIn, getMe, signOut, signOutAll, getConfig } = createAuthController(options)
  const router = express.Router()
  // these routes change state through the session cookie, and SameSite=Lax does not stop a request from a sibling subdomain,
  // so they get the same Origin check as /v1/me writes (reads pass; no clientOrigin configured refuses them, failing closed)
  const requireOrigin = createRequireOrigin(options.clientOrigin)

  // public: the frontend reads this before it knows whether anyone is signed in; it holds nothing personal, so it stays cacheable
  router.get('/config', getConfig)
  // sign-in answers with the user's name and email and sets a cookie, so it is never cached
  // only /me is guarded by a session: sign-in can't require one, and sign-out must work even with an expired one
  router.post('/google', noStore, requireOrigin, googleSignIn)
  // who-am-I is personal data: no-store so a shared cache can't hand one person's identity to another
  router.get('/me', noStore, requireAuth, getMe)
  router.post('/signout', noStore, requireOrigin, signOut)
  // signing out everywhere needs to know whose sessions to delete, so it is guarded
  router.post('/signout-all', noStore, requireOrigin, requireAuth, signOutAll)

  return router
}

module.exports = createAuthRoutes
