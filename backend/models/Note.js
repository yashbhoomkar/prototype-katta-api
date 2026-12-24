// model: one reader's private note on one problem
const mongoose = require('mongoose')

// WHY 16000: JSON escaping can take 6 bytes per character, and 16000*6 plus the wrapper stays under express.json()'s default
// 100 KB limit, so app.js needs no special parser and a note at the limit is never refused with a 413
const MAX_NOTE_LENGTH = 16000

// versionKey false: the last save wins, so Mongoose's __v would only add noise to the rows
const noteSchema = new mongoose.Schema({
  userId: { type: mongoose.Schema.Types.ObjectId, required: true },
  slug: { type: String, required: true },
  // an empty note is deleted instead of stored, so a row always has text
  text: { type: String, required: true },
  // returned to the page so it can show when the note was last saved
  updatedAt: { type: Date, required: true },
}, { versionKey: false })

// unique so there is one note per problem and the upsert can never duplicate it; userId leads so the list and account deletion use it
noteSchema.index({ userId: 1, slug: 1 }, { unique: true })

module.exports = mongoose.model('Note', noteSchema)
module.exports.MAX_NOTE_LENGTH = MAX_NOTE_LENGTH
