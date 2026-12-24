// model: work from before the merge that the new site cannot show as its own (Lab designs, other judges' results, the loser of two different saves).
// WHY its own collection: it must never count as a pass or overwrite live work, yet must not be lost.
const mongoose = require('mongoose')

// WHY a string _id: services/accountMerge derives it from the source row, so a second run lands on the same row instead of adding a copy
// WHY data is Mixed: the original is kept verbatim, and its shape differs per source and kind
const earlierWorkSchema = new mongoose.Schema({
  _id: { type: String },
  userId: { type: mongoose.Schema.Types.ObjectId, required: true },
  source: { type: String, required: true },
  kind: { type: String, required: true },
  problem: { type: String, default: null },
  at: { type: Date },
  data: { type: mongoose.Schema.Types.Mixed },
}, { versionKey: false, collection: 'earlier_work' })

// WHY userId leads: the reader's list by kind, newest first, and account deletion both use this one index
earlierWorkSchema.index({ userId: 1, kind: 1, at: 1 })

module.exports = mongoose.model('EarlierWork', earlierWorkSchema)
