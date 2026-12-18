// model: the running totals of judged submissions for one problem, behind the acceptance rate on the problems list.
// WHY a counter document and not a count over `submissions`: those rows are trimmed to 50 per reader per problem (JUDGE.md 9.2), so counting them would read low
// and an aggregation per list request would scan the whole collection; one tiny row per problem is read in one query and updated with one atomic $inc.
const mongoose = require('mongoose')

// versionKey false: the only writer is an atomic $inc/$max, so Mongoose's __v would only add noise
const problemStatSchema = new mongoose.Schema({
  slug: { type: String, required: true },
  // judged submissions that reached a final verdict (the judge's own failures are not counted, so they cannot lower the rate); Run never counts
  submissions: { type: Number, default: 0 },
  accepted: { type: Number, default: 0 },
}, { versionKey: false })

// unique so the upsert that creates a problem's first counter can never create two, and a read by slug is one index hit
problemStatSchema.index({ slug: 1 }, { unique: true })

module.exports = mongoose.model('ProblemStat', problemStatSchema)
