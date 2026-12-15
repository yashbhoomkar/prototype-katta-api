// model: a note that an account deletion has started and is not known to be finished
const mongoose = require('mongoose')

// written before anything is deleted and kept for a grace period after the user row is gone (see services/accountDeletion.js),
// so a crash or a failed delete halfway is finished by the retry, and a late save's stray row is still swept
// versionKey false: nothing edits these rows, so Mongoose's __v would only add noise
const pendingDeletionSchema = new mongoose.Schema({
  // unique so a repeated DELETE while one is pending is the same single note
  userId: { type: mongoose.Schema.Types.ObjectId, required: true, unique: true },
  // when the latest attempt started: the retry leaves a young note alone (it may be running) and ends the grace period from it
  at: { type: Date, required: true },
}, { versionKey: false })

module.exports = mongoose.model('PendingDeletion', pendingDeletionSchema)
