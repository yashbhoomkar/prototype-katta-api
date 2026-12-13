// controller: Google sign-in, who am I, and sign-out
const jwt = require('jsonwebtoken')
const User = require('../models/User')
const { COOKIE_NAME, sessionCookieOptions } = require('../middleware/requireAuth')

// matches the JWT expiresIn of 7d so the cookie and the token expire together
const WEEK_MS = 7 * 24 * 60 * 60 * 1000

// whitelist the fields we return so internal ones (googleSub, timestamps) never leak
const publicUser = (u) => ({ id: u.id, email: u.email, name: u.name, picture: u.picture })

// verifyToken(credential) returns the Google payload, or throws
const createAuthController = ({ verifyToken, jwtSecret, secureCookie, googleClientId, signinRequired = false }) => {
  // shared with DELETE /me so sign-in, sign-out and account deletion all use identical cookie options
  const cookieOptions = sessionCookieOptions(secureCookie)

  // the browser only ever sends us a Google ID token; we verify it and issue our own session
  const googleSignIn = async (req, res) => {
    const { credential } = req.body || {}
    // reject missing or non-string input before it reaches the verifier
    if (typeof credential !== 'string' || credential.trim() === '') {
      return res.status(400).json({ error: 'credential is required' })
    }

    // verification is server-side with our audience; any failure is a 401, with no detail about why
    let payload
    try {
      payload = await verifyToken(credential)
    } catch (err) {
      return res.status(401).json({ error: 'Invalid Google credential' })
    }
    // email_verified is required so nobody can sign in with an unverified address
    if (!payload || !payload.sub || !payload.email || payload.email_verified !== true) {
      return res.status(401).json({ error: 'Google email is not verified' })
    }

    // upsert on googleSub so a second sign-in doesn't duplicate; $setOnInsert keeps createdAt from the first visit
    const user = await User.findOneAndUpdate(
      { googleSub: payload.sub },
      {
        $set: { email: payload.email, name: payload.name, picture: payload.picture, lastLoginAt: new Date() },
        $setOnInsert: { createdAt: new Date() },
      },
      { upsert: true, returnDocument: 'after' }
    )

    // short-lived signed session; only the user id goes in the token, and HS256 is the one algorithm we accept on verify
    const token = jwt.sign({ sub: user.id }, jwtSecret, { expiresIn: '7d' })
    res.cookie(COOKIE_NAME, token, { ...cookieOptions, maxAge: WEEK_MS })
    res.status(200).json({ user: publicUser(user) })
  }

  // requireAuth has already loaded the user, so this just reports who they are (lets the frontend restore the session)
  const getMe = (req, res) => res.status(200).json({ user: publicUser(req.user) })

  // clear with the same options as when set, otherwise the browser keeps the cookie; 204 because there is nothing to return
  const signOut = (req, res) => {
    res.clearCookie(COOKIE_NAME, cookieOptions)
    res.status(204).end()
  }

  // public so the frontend knows how to render sign-in before anyone is signed in
  // a Google client ID is public by design (it is embedded in every page that shows the Google button), so returning it leaks nothing; the secret never leaves the server
  const getConfig = (req, res) => {
    // short shared cache: it only changes on deploy, but a flipped SIGNIN_REQUIRED should reach readers within minutes
    res.set('Cache-Control', 'public, max-age=300')
    res.status(200).json({ enabled: true, provider: 'google', clientId: googleClientId, signinRequired })
  }

  return { googleSignIn, getMe, signOut, getConfig }
}

module.exports = { createAuthController }
