// model: one reader's finished submissions in one 15-minute UTC slot, the data behind the profile heat map and the acceptance rate.
// WHY a counter and not a count over `submissions`: those rows are trimmed to 50 per reader per problem (JUDGE.md 9.2), so a heavy reader's map read low.
// WHY 15-minute UTC slots and not a day: the reader's day depends on their time zone (the page sends `tz`), so a stored UTC day would put late-evening
// work on the wrong cell. Every real zone's offset is a whole number of 15 minutes (Kolkata +5:30, Kathmandu +5:45), so slots sum EXACTLY into any zone's days,
// daylight saving included, and the read is still one grouped query. A reader is capped at 100 submissions a day, so at most that many small rows a day exist.
const mongoose = require('mongoose')

// the slot width in milliseconds; one constant shared by the writer and the backfill so they can never disagree on where a slot starts
const SLOT_MS = 15 * 60 * 1000

// the start of the slot an instant falls in
const slotOf = (instant) => new Date(Math.floor(new Date(instant).getTime() / SLOT_MS) * SLOT_MS)

// versionKey false: the only writer is an atomic $inc/$max, so Mongoose's __v would only add noise
const userActivitySchema = new mongoose.Schema({
  userId: { type: mongoose.Schema.Types.ObjectId, required: true },
  // when the submission was made (its createdAt, as the heat map always used), floored to the slot
  slot: { type: Date, required: true },
  // every submission that reached a final verdict in the slot
  submissions: { type: Number, default: 0 },
  accepted: { type: Number, default: 0 },
  // of `submissions`, the ones the judge itself failed (Judge Error / Judge Timeout): shown on the map but left out of the acceptance rate, as the profile always did
  unjudged: { type: Number, default: 0 },
  // Accepted submissions that were solved with the solution (Submission.solvedWithSolution): counted here and nowhere else, so they are not in `submissions` or `accepted`
  // and a day with only these is not an active day, which is what keeps them out of the streaks and the acceptance rate
  assisted: { type: Number, default: 0 },
}, { versionKey: false })

// unique so the upsert that opens a slot can never create two rows for it; userId leads so the heat map's range read, the profile totals and account deletion all use it
userActivitySchema.index({ userId: 1, slot: 1 }, { unique: true })

module.exports = mongoose.model('UserActivity', userActivitySchema)
module.exports.SLOT_MS = SLOT_MS
module.exports.slotOf = slotOf
