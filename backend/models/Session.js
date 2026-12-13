// model: one signed-in browser; the cookie holds a random token, the database holds only its hash
const mongoose = require('mongoose')

const sessionSchema = new mongoose.Schema({
  // HMAC of the cookie token, never the token itself, so a database leak gives no working cookies; unique so a lookup finds exactly one row
  tokenHash: { type: String, required: true, unique: true },
  // indexed because sign-out-everywhere and account deletion delete by user
  userId: { type: mongoose.Schema.Types.ObjectId, required: true, index: true },
  // fixed at sign-in so sliding renewal can cap a session's total life
  createdAt: { type: Date, default: Date.now },
  // lets requireAuth renew at most once a day instead of writing on every request
  lastUsedAt: { type: Date, default: Date.now },
  expiresAt: { type: Date, required: true },
})

// TTL index: MongoDB deletes expired sessions itself, so no cleanup job is needed (0 = remove at the expiresAt time)
sessionSchema.index({ expiresAt: 1 }, { expireAfterSeconds: 0 })

module.exports = mongoose.model('Session', sessionSchema)
