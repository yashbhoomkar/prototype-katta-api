// service: recomputes the submission counters (models/ProblemStat.js, models/UserActivity.js) from the submission rows that exist, for the rollout and for repairs.
// WHY $max and not $set or $inc: it must be safe to run twice and safe to run while the live counters are already counting. Rows are only ever trimmed, so the rows
// show AT MOST the true count, and a live counter is at least what the rows show once it has seen them; taking the larger of the two never lowers a live counter,
// never double-counts a row that was counted live, and lets a second run change nothing.
const Submission = require('../models/Submission')
const ProblemStat = require('../models/ProblemStat')
const UserActivity = require('../models/UserActivity')
const { SLOT_MS } = require('../models/UserActivity')

// WHY batched: one bulkWrite per BATCH groups, not one write per group, so a big history costs a few round trips
const BATCH = 1000
// only ended rows count, exactly as the live path (finish) counts them; the judge's own failures are `unjudged` and stay out of a problem's totals
const JUDGE_FAILED = ['Judge Timeout', 'Judge Error']

// runs one grouped read and writes its groups in batches; `toOp` turns a group into a bulkWrite operation
const writeGroups = async (pipeline, model, toOp) => {
  let ops = []
  let written = 0
  const flush = async () => {
    if (!ops.length) return
    await model.bulkWrite(ops, { ordered: false })
    written += ops.length
    ops = []
  }
  // a cursor so the groups stream through memory a batch at a time instead of loading a heavy site's whole history
  for await (const g of Submission.aggregate(pipeline).cursor()) {
    ops.push(toOp(g))
    if (ops.length >= BATCH) await flush()
  }
  await flush()
  return written
}

// returns { activity, problems }: how many counter rows were checked
const backfillStats = async () => {
  const done = { status: 'done', verdict: { $exists: true } }
  const activity = await writeGroups([
    { $match: done },
    { $group: {
      // the slot start, by the same arithmetic as slotOf (models/UserActivity.js): createdAt minus its remainder in the slot, which stays a date
      _id: { userId: '$userId', slot: { $subtract: ['$createdAt', { $mod: [{ $toLong: '$createdAt' }, SLOT_MS] }] } },
      submissions: { $sum: 1 },
      accepted: { $sum: { $cond: [{ $eq: ['$verdict', 'Accepted'] }, 1, 0] } },
      unjudged: { $sum: { $cond: [{ $in: ['$verdict', JUDGE_FAILED] }, 1, 0] } },
    } },
  ], UserActivity, (g) => ({
    updateOne: {
      filter: { userId: g._id.userId, slot: g._id.slot },
      update: { $max: { submissions: g.submissions, accepted: g.accepted, unjudged: g.unjudged } },
      upsert: true,
    },
  }))
  const problems = await writeGroups([
    { $match: { ...done, verdict: { $exists: true, $nin: JUDGE_FAILED } } },
    { $group: { _id: '$problem', submissions: { $sum: 1 }, accepted: { $sum: { $cond: [{ $eq: ['$verdict', 'Accepted'] }, 1, 0] } } } },
  ], ProblemStat, (g) => ({
    updateOne: { filter: { slug: g._id }, update: { $max: { submissions: g.submissions, accepted: g.accepted } }, upsert: true },
  }))
  return { activity, problems }
}

module.exports = { backfillStats }
