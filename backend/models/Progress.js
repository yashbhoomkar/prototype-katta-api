// model: one tick, "this reader read this article" or "attempted / solved this problem"
const mongoose = require('mongoose')

// the statuses each kind may hold; one table so the controller and the schema can't disagree
// "solved" is the reader's own word until there is a judge (API-DESIGN 3.4)
const STATUSES = { article: ['read'], problem: ['attempted', 'solved'] }

// versionKey false: nothing here is edited concurrently, so Mongoose's __v would only add noise to the rows
const progressSchema = new mongoose.Schema({
  userId: { type: mongoose.Schema.Types.ObjectId, required: true },
  // the kind lives in the row (not two collections) so one query returns every tick for the lists
  kind: { type: String, enum: ['article', 'problem'], required: true },
  slug: { type: String, required: true },
  status: { type: String, required: true },
  // when the status last changed, so "continue where you left off" and streaks can use it later
  at: { type: Date, required: true },
}, { versionKey: false })

// unique so a tick exists at most once and an upsert can never duplicate it; userId leads so GET /me/progress and account deletion use it
progressSchema.index({ userId: 1, kind: 1, slug: 1 }, { unique: true })

module.exports = mongoose.model('Progress', progressSchema)
module.exports.STATUSES = STATUSES
