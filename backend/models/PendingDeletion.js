// model: a note that an account deletion has started and is not known to be finished
const mongoose = require('mongoose')

// written before anything is deleted and removed only after every collection is clean, so a crash or a failed delete halfway
// leaves this row behind and the retry at startup can finish the job (the user row, which says who to delete, is already gone by then)
// versionKey false: nothing edits these rows, so Mongoose's __v would only add noise
const pendingDeletionSchema = new mongoose.Schema({
  // unique so a repeated DELETE while one is pending is the same single note
  userId: { type: mongoose.Schema.Types.ObjectId, required: true, unique: true },
  // when the deletion started, so a retry can leave alone one that is still running
  at: { type: Date, required: true },
}, { versionKey: false })

module.exports = mongoose.model('PendingDeletion', pendingDeletionSchema)
