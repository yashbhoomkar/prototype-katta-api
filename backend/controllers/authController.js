// controller: Google sign-in, who am I, and sign-out
const jwt = require('jsonwebtoken')
const User = require('../models/User')
const { COOKIE_NAME } = require('../middleware/requireAuth')

const WEEK_MS = 7 * 24 * 60 * 60 * 1000

const publicUser = (u) => ({ id: u.id, email: u.email, name: u.name, picture: u.picture })

// verifyToken(credential) returns the Google payload, or throws
const createAuthController = ({ verifyToken, jwtSecret, secureCookie }) => {
  const cookieOptions = { httpOnly: true, sameSite: 'lax', secure: secureCookie, path: '/' }

  const googleSignIn = async (req, res) => {
    const { credential } = req.body || {}
    if (typeof credential !== 'string' || credential.trim() === '') {
      return res.status(400).json({ error: 'credential is required' })
    }

    let payload
    try {
      payload = await verifyToken(credential)
    } catch (err) {
      return res.status(401).json({ error: 'Invalid Google credential' })
    }
    if (!payload || !payload.sub || !payload.email || payload.email_verified !== true) {
      return res.status(401).json({ error: 'Google email is not verified' })
    }

    const user = await User.findOneAndUpdate(
      { googleId: payload.sub },
      {
        $set: { email: payload.email, name: payload.name, picture: payload.picture, lastLoginAt: new Date() },
        $setOnInsert: { createdAt: new Date() },
      },
      { upsert: true, new: true }
    )

    const token = jwt.sign({ sub: user.id }, jwtSecret, { expiresIn: '7d' })
    res.cookie(COOKIE_NAME, token, { ...cookieOptions, maxAge: WEEK_MS })
    res.status(200).json({ user: publicUser(user) })
  }

  const getMe = (req, res) => res.status(200).json({ user: publicUser(req.user) })

  const signOut = (req, res) => {
    res.clearCookie(COOKIE_NAME, cookieOptions)
    res.status(204).end()
  }

  return { googleSignIn, getMe, signOut }
}

module.exports = { createAuthController }
