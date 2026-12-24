// model: one bookmark, "this reader marked this problem"
const mongoose = require('mongoose')

// its own collection, not a Progress status, so bookmarking never changes or is cleared by the solved tick
// versionKey false: a mark is never edited, so Mongoose's __v would only add noise to the rows
const markSchema = new mongoose.Schema({
  userId: { type: mongoose.Schema.Types.ObjectId, required: true },
  slug: { type: String, required: true },
  // when it was first marked, so the list can keep the order the reader built it in
  at: { type: Date, required: true },
}, { versionKey: false })

// unique so a repeat or a racing double click cannot make two marks; userId leads so the list and account deletion use it
markSchema.index({ userId: 1, slug: 1 }, { unique: true })

module.exports = mongoose.model('Mark', markSchema)
