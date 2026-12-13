// controller: Google sign-in, who am I, and sign-out
const User = require('../models/User')
const { COOKIE_NAME, sessionCookieOptions } = require('../middleware/requireAuth')
const { createSessionService, SESSION_MS } = require('../services/sessions')
const { TERMS_VERSION } = require('../config')

// whitelist the fields we return so internal ones (googleSub, timestamps) never leak
const publicUser = (u) => ({ id: u.id, email: u.email, name: u.name, picture: u.picture })

// verifyToken(credential) returns the Google payload, or throws
const createAuthController = ({ verifyToken, sessionSecret, secureCookie, googleClientId, signinRequired = false }) => {
  // shared with DELETE /me so sign-in, sign-out and account deletion all use identical cookie options
  const cookieOptions = sessionCookieOptions(secureCookie)
  const sessions = createSessionService(sessionSecret)

  // the browser only ever sends us a Google ID token; we verify it and issue our own session
  const googleSignIn = async (req, res) => {
    const { credential, termsAccepted } = req.body || {}
    // checked first, before Google or the database, so nobody is signed in or stored without accepting the current Terms
    if (termsAccepted !== TERMS_VERSION) {
      return res.status(400).json({ error: 'terms_required', termsVersion: TERMS_VERSION })
    }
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
    const upsertUser = () => User.findOneAndUpdate(
      { googleSub: payload.sub },
      {
        $set: { email: payload.email, name: payload.name, picture: payload.picture, lastLoginAt: new Date() },
        $setOnInsert: { createdAt: new Date() },
      },
      { upsert: true, returnDocument: 'after' }
    )
    // WHY: two first sign-ins at once (two tabs) can both try to insert; the loser gets a duplicate-key error (11000),
    // and a retry then finds the winner's row and updates it, so the person is signed in instead of seeing a 500
    let user
    try {
      user = await upsertUser()
    } catch (err) {
      if (err && err.code === 11000) user = await upsertUser()
      else throw err
    }

    // record acceptance only when missing or for a new version, so terms.at stays the moment they first accepted this version
    // a separate conditional update (not part of the upsert) because $set would overwrite `at` on every sign-in
    if (!user.terms || user.terms.version !== TERMS_VERSION) {
      user = await User.findByIdAndUpdate(user._id, { $set: { terms: { at: new Date(), version: TERMS_VERSION } } }, { returnDocument: 'after' })
    }

    // the cookie holds a random token; the database keeps only its hash, and the cookie lives as long as the session row
    const token = await sessions.createSession(user._id)
    res.cookie(COOKIE_NAME, token, { ...cookieOptions, maxAge: SESSION_MS })
    res.status(200).json({ user: publicUser(user) })
  }

  // requireAuth has already loaded the user, so this just reports who they are (lets the frontend restore the session)
  const getMe = (req, res) => res.status(200).json({ user: publicUser(req.user) })

  // deletes this browser's session, then clears the cookie with the same options as when set, otherwise the browser keeps it
  // 204 because there is nothing to return; works with no cookie or an already-gone session, so signing out never fails
  const signOut = async (req, res) => {
    const token = req.cookies && req.cookies[COOKIE_NAME]
    if (token) await sessions.deleteSession(token)
    res.clearCookie(COOKIE_NAME, cookieOptions)
    res.status(204).end()
  }

  // "sign out everywhere" (lost phone, shared computer): requireAuth has set req.user, so every session of theirs goes
  const signOutAll = async (req, res) => {
    await sessions.deleteAllForUser(req.user._id)
    res.clearCookie(COOKIE_NAME, cookieOptions)
    res.status(204).end()
  }

  // public so the frontend knows how to render sign-in before anyone is signed in
  // a Google client ID is public by design (it is embedded in every page that shows the Google button), so returning it leaks nothing; the secret never leaves the server
  const getConfig = (req, res) => {
    // short shared cache: it only changes on deploy, but a flipped SIGNIN_REQUIRED should reach readers within minutes
    res.set('Cache-Control', 'public, max-age=300')
    res.status(200).json({ enabled: true, provider: 'google', clientId: googleClientId, signinRequired, termsVersion: TERMS_VERSION })
  }

  return { googleSignIn, getMe, signOut, signOutAll, getConfig }
}

module.exports = { createAuthController }
