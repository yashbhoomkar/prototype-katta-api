// middleware: lets a request through only if it has a valid session cookie
const jwt = require('jsonwebtoken')
const User = require('../models/User')

// shared by sign-in, sign-out and this guard so they always agree on the cookie
const COOKIE_NAME = 'tk_session'

// one definition of the cookie's options: setting and clearing must match exactly, or the browser keeps a stale session
// httpOnly so page scripts (and any XSS) can't read it; Lax so it isn't sent on cross-site POSTs; Secure only over HTTPS
const sessionCookieOptions = (secure) => ({ httpOnly: true, sameSite: 'lax', secure, path: '/' })

// the secret is injected so tests and prod can use different keys
const createRequireAuth = (jwtSecret) => async (req, res, next) => {
  const token = req.cookies && req.cookies[COOKIE_NAME]
  // no cookie means signed out (sign-in is optional, so this is a normal case)
  if (!token) return res.status(401).json({ error: 'Signed out' })

  let sub
  try {
    // only HS256 is allowed so a forged 'alg: none' or key-confusion token is rejected
    ;({ sub } = jwt.verify(token, jwtSecret, { algorithms: ['HS256'] }))
  } catch (err) {
    // expired, tampered or malformed tokens all look the same to the client: signed out
    return res.status(401).json({ error: 'Signed out' })
  }

  try {
    const user = await User.findById(sub)
    // a valid token for a deleted user must not grant access
    if (!user) return res.status(401).json({ error: 'Signed out' })
    req.user = user
    next()
  } catch (err) {
    // a database failure is our fault, not a signed-out user: hand it to the error handler (500) so it is not hidden as 401
    next(err)
  }
}

module.exports = { createRequireAuth, COOKIE_NAME, sessionCookieOptions }
