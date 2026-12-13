// service: creates, finds and ends database-backed sessions
const crypto = require('crypto')
const Session = require('../models/Session')

const DAY_MS = 24 * 60 * 60 * 1000
// a session lasts 30 days from its last renewal: long enough that regular readers stay signed in, short enough that a stolen cookie dies
const SESSION_DAYS = 30
// renew at most once a day so an active user costs one extra write a day, not one per request
const RENEW_AFTER_DAYS = 1
// hard ceiling from sign-in: sliding renewal can never keep one cookie alive forever, so users re-authenticate every 90 days
const MAX_SESSION_DAYS = 90

// shared with the cookie so the cookie and the session row expire together
const SESSION_MS = SESSION_DAYS * DAY_MS

// the secret is injected so tests and prod can use different keys
const createSessionService = (sessionSecret) => {
  // HMAC (not a plain hash) so even someone with the database cannot recompute hashes without the server secret
  const hashToken = (token) => crypto.createHmac('sha256', sessionSecret).update(token).digest('hex')

  // returns the raw token for the cookie; only its hash is stored
  const createSession = async (userId) => {
    // 32 random bytes = 256 bits, unguessable; base64url is safe inside a cookie
    const token = crypto.randomBytes(32).toString('base64url')
    const now = Date.now()
    await Session.create({ tokenHash: hashToken(token), userId, createdAt: new Date(now), lastUsedAt: new Date(now), expiresAt: new Date(now + SESSION_MS) })
    return token
  }

  // returns the live session row, or null; the expiry check is explicit because the TTL sweep only runs about once a minute
  const findSession = (token) => Session.findOne({ tokenHash: hashToken(token), expiresAt: { $gt: new Date() } })

  // sliding renewal: push expiry out when the session was last used over a day ago, never past the 90-day ceiling
  // returns true when it renewed, so the caller knows the browser cookie needs a fresh maxAge too
  const renewIfDue = async (session) => {
    const now = Date.now()
    if (now - session.lastUsedAt.getTime() <= RENEW_AFTER_DAYS * DAY_MS) return false
    const ceiling = session.createdAt.getTime() + MAX_SESSION_DAYS * DAY_MS
    session.lastUsedAt = new Date(now)
    session.expiresAt = new Date(Math.min(now + SESSION_MS, ceiling))
    await session.save()
    return true
  }

  // deleteOne is a no-op for a missing row, so signing out twice is harmless
  const deleteSession = (token) => Session.deleteOne({ tokenHash: hashToken(token) })

  const deleteAllForUser = (userId) => Session.deleteMany({ userId })

  return { createSession, findSession, renewIfDue, deleteSession, deleteAllForUser }
}

module.exports = { createSessionService, SESSION_MS, SESSION_DAYS, RENEW_AFTER_DAYS, MAX_SESSION_DAYS }
