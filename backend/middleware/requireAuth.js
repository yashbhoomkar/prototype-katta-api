// middleware: lets a request through only if it has a valid session cookie
const User = require('../models/User')
const { createSessionService } = require('../services/sessions')

// shared by sign-in, sign-out and this guard so they always agree on the cookie
const COOKIE_NAME = 'tk_session'

// one definition of the cookie's options: setting and clearing must match exactly, or the browser keeps a stale session
// httpOnly so page scripts (and any XSS) can't read it; Lax so it isn't sent on cross-site POSTs; Secure only over HTTPS
const sessionCookieOptions = (secure) => ({ httpOnly: true, sameSite: 'lax', secure, path: '/' })

// WHY one reader of the cookie for the guard and sign-out: cookie-parser turns a "j:{...}" value into an object, which the session hash
// cannot take (a 500 any visitor could cause), and no token we issue is anything but a string, so anything else is no token at all
const sessionToken = (req) => {
  const token = req.cookies && req.cookies[COOKIE_NAME]
  return typeof token === 'string' ? token : undefined
}

// the secret is injected so tests and prod can use different keys
// secure must match sign-in so the re-set cookie replaces the original instead of sitting beside it
// WHY one resolver behind two middlewares: "who is signed in" must be decided the same way whether the route insists (requireAuth) or only
// wants to know (optionalAuth), so a rule fixed in one (expiry, deleted user, cookie renewal) can never be missed in the other
// testUser is null everywhere except a deployment with AUTH_DISABLED=renovate (server.js passes it only then); see the end of the resolver
const createResolver = (sessionSecret, secure, testUser = null) => {
  const sessions = createSessionService(sessionSecret)

  // returns the user, or null when the request is signed out; a database failure throws (our fault, not a signed-out reader)
  return async (req, res) => {
    const token = sessionToken(req)
    // WHY here, in the one resolver: with AUTH_DISABLED=renovate a request that is signed out for any reason (no cookie, an expired or unknown session,
    // a deleted user) runs as the fixed test user, so requireAuth, optionalAuth and /auth/me all agree and no route needs its own check; a real, live
    // session still wins, so a person who does sign in with Google on renovate keeps their own account; with no testUser (every other deployment) this is null as before
    const signedOut = testUser
    // no cookie means signed out (sign-in is optional, so this is a normal case)
    if (!token) return signedOut
    const session = await sessions.findSession(token)
    // unknown, expired or signed-out sessions all look the same to the client: signed out
    if (!session) return signedOut
    const user = await User.findById(session.userId)
    // a session for a deleted user must not grant access
    if (!user) return signedOut
    // the cookie's maxAge was fixed at sign-in, so when the row is extended the cookie is re-set (same token) or the browser would drop it at day 30
    if (await sessions.renewIfDue(session)) {
      res.cookie(COOKIE_NAME, token, { ...sessionCookieOptions(secure), maxAge: session.expiresAt.getTime() - Date.now() })
    }
    return user
  }
}

const createRequireAuth = (sessionSecret, secure = false, testUser = null) => {
  const resolve = createResolver(sessionSecret, secure, testUser)
  return async (req, res, next) => {
    try {
      const user = await resolve(req, res)
      if (!user) return res.status(401).json({ error: 'Signed out' })
      req.user = user
      next()
    } catch (err) {
      // a database failure is our fault, not a signed-out user: hand it to the error handler (500) so it is not hidden as 401
      next(err)
    }
  }
}

// like requireAuth but never refuses: it sets req.user for a signed-in request and leaves it unset otherwise
// WHY: the article route serves every reader, and only chooses how much of a paid article to send (the full text or the preview)
const createOptionalAuth = (sessionSecret, secure = false, testUser = null) => {
  const resolve = createResolver(sessionSecret, secure, testUser)
  return async (req, res, next) => {
    try {
      const user = await resolve(req, res)
      if (user) req.user = user
      next()
    } catch (err) {
      next(err)
    }
  }
}

module.exports = { createRequireAuth, createOptionalAuth, sessionToken, COOKIE_NAME, sessionCookieOptions }
