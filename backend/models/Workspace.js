// model: one reader's work on one problem (the written answer and the canvas), saved by autosave
const mongoose = require('mongoose')

// limits live here so the controller and the tests share one definition
// 50,000 characters is far more than an answer needs, yet small enough that a stuck autosave can't fill the database
const MAX_ANSWER_LENGTH = 50000
// the canvas is opaque JSON the server never reads, so its size is the only thing we can bound
const MAX_DESIGN_BYTES = 200000

// one row per (user, problem); design is Mixed because the server must store the canvas exactly as the page sent it
// minimize false because Mongoose would otherwise drop an empty canvas `{}` and the reader would get null back
// versionKey false so Mongoose's own __v never sits next to our `version`, which clients rely on for conflict detection
const workspaceSchema = new mongoose.Schema({
  userId: { type: mongoose.Schema.Types.ObjectId, required: true },
  // the problem slug (not an id): content lives in files, and slugs never change (API-DESIGN rule 5)
  problem: { type: String, required: true },
  answer: { type: String, default: '' },
  design: { type: mongoose.Schema.Types.Mixed, default: null },
  // counts saves; the PUT must send the version it last saw, so two tabs can't silently overwrite each other
  version: { type: Number, required: true },
  updatedAt: { type: Date, required: true },
}, { minimize: false, versionKey: false })

// unique so two first saves can't both insert: the loser gets a duplicate-key error, which becomes the 409; also serves every lookup and the delete by userId
workspaceSchema.index({ userId: 1, problem: 1 }, { unique: true })

module.exports = mongoose.model('Workspace', workspaceSchema)
module.exports.MAX_ANSWER_LENGTH = MAX_ANSWER_LENGTH
module.exports.MAX_DESIGN_BYTES = MAX_DESIGN_BYTES
