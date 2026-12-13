// middleware: lets a request through only if it has a valid session cookie
const User = require('../models/User')
const { createSessionService } = require('../services/sessions')

// shared by sign-in, sign-out and this guard so they always agree on the cookie
const COOKIE_NAME = 'tk_session'

// one definition of the cookie's options: setting and clearing must match exactly, or the browser keeps a stale session
// httpOnly so page scripts (and any XSS) can't read it; Lax so it isn't sent on cross-site POSTs; Secure only over HTTPS
const sessionCookieOptions = (secure) => ({ httpOnly: true, sameSite: 'lax', secure, path: '/' })

// the secret is injected so tests and prod can use different keys
// secure must match sign-in so the re-set cookie replaces the original instead of sitting beside it
const createRequireAuth = (sessionSecret, secure = false) => {
  const sessions = createSessionService(sessionSecret)

  return async (req, res, next) => {
    const token = req.cookies && req.cookies[COOKIE_NAME]
    // no cookie means signed out (sign-in is optional, so this is a normal case)
    if (!token) return res.status(401).json({ error: 'Signed out' })

    try {
      const session = await sessions.findSession(token)
      // unknown, expired or signed-out sessions all look the same to the client: signed out
      if (!session) return res.status(401).json({ error: 'Signed out' })
      const user = await User.findById(session.userId)
      // a session for a deleted user must not grant access
      if (!user) return res.status(401).json({ error: 'Signed out' })
      // the cookie's maxAge was fixed at sign-in, so when the row is extended the cookie is re-set (same token) or the browser would drop it at day 30
      if (await sessions.renewIfDue(session)) {
        res.cookie(COOKIE_NAME, token, { ...sessionCookieOptions(secure), maxAge: session.expiresAt.getTime() - Date.now() })
      }
      req.user = user
      next()
    } catch (err) {
      // a database failure is our fault, not a signed-out user: hand it to the error handler (500) so it is not hidden as 401
      next(err)
    }
  }
}

module.exports = { createRequireAuth, COOKIE_NAME, sessionCookieOptions }
