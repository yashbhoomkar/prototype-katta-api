// service: recomputes the submission counters (models/ProblemStat.js, models/UserActivity.js) from the submission rows that exist, for the rollout and for repairs.
// WHY $max and not $set or $inc: it must be safe to run twice and safe to run while the live counters are already counting. Rows are only ever trimmed, so the rows
// show AT MOST the true count, and a live counter is at least what the rows show once it has seen them; taking the larger of the two never lowers a live counter,
// never double-counts a row that was counted live, and lets a second run change nothing.
const Submission = require('../models/Submission')
const ProblemStat = require('../models/ProblemStat')
const UserActivity = require('../models/UserActivity')
const { SLOT_MS } = require('../models/UserActivity')
const HldSubmission = require('../judge2/hld/submit/model')
const { LldSubmission } = require('../judge2/lld/submit/model')

// WHY batched: one bulkWrite per BATCH groups, not one write per group, so a big history costs a few round trips
const BATCH = 1000
// only ended rows count, exactly as the live path (finish) counts them; the judge's own failures are `unjudged` and stay out of a problem's totals
const JUDGE_FAILED = ['Judge Timeout', 'Judge Error']
// an Accepted row of a design copied from the solution. WHY from fromSolution and the verdict and not from the stored solvedWithSolution: those two are always on the row, so a
// row whose end was written but whose mark was lost to a crash is still counted the way the live path (services/finalStats.js) counts it
const ASSISTED = { $and: [{ $eq: ['$fromSolution', true] }, { $eq: ['$verdict', 'Accepted'] }] }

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
    // WHY unioned before the group and not backfilled apart: a slot's counter is the sum over the three judges, and $max of separate sums would read low.
    // An HLD pass is written as Accepted, which is how the live path counts it (services/finalStats.js recordSubmitDay)
    { $unionWith: { coll: HldSubmission.collection.name, pipeline: [{ $project: { userId: 1, createdAt: 1, verdict: { $cond: ['$passed', 'Accepted', '$verdict'] } } }] } },
    { $unionWith: { coll: LldSubmission.collection.name, pipeline: [{ $match: done }, { $project: { userId: 1, createdAt: 1, verdict: 1 } }] } },
    { $group: {
      // the slot start, by the same arithmetic as slotOf (models/UserActivity.js): createdAt minus its remainder in the slot, which stays a date
      _id: { userId: '$userId', slot: { $subtract: ['$createdAt', { $mod: [{ $toLong: '$createdAt' }, SLOT_MS] }] } },
      // WHY the solution-assisted Accepteds are left out of submissions and accepted and counted as `assisted`: exactly what the live path does (services/finalStats.js),
      // or a repair would put them back into the streaks
      submissions: { $sum: { $cond: [ASSISTED, 0, 1] } },
      accepted: { $sum: { $cond: [{ $and: [{ $eq: ['$verdict', 'Accepted'] }, { $not: [ASSISTED] }] }, 1, 0] } },
      unjudged: { $sum: { $cond: [{ $in: ['$verdict', JUDGE_FAILED] }, 1, 0] } },
      assisted: { $sum: { $cond: [ASSISTED, 1, 0] } },
    } },
  ], UserActivity, (g) => ({
    updateOne: {
      filter: { userId: g._id.userId, slot: g._id.slot },
      update: { $max: { submissions: g.submissions, accepted: g.accepted, unjudged: g.unjudged, assisted: g.assisted } },
      upsert: true,
    },
  }))
  const problems = await writeGroups([
    { $match: { ...done, verdict: { $exists: true, $nin: JUDGE_FAILED }, $nor: [{ fromSolution: true, verdict: 'Accepted' }] } },
    { $project: { problem: 1, verdict: 1 } },
    // WHY the new judge's Submits in one group with the old ones: the live column adds both up, and $max of separate sums would read low
    { $unionWith: { coll: LldSubmission.collection.name, pipeline: [{ $match: { ...done, verdict: { $exists: true, $nin: JUDGE_FAILED } } }, { $project: { problem: 1, verdict: 1 } }] } },
    { $group: { _id: '$problem', submissions: { $sum: 1 }, accepted: { $sum: { $cond: [{ $eq: ['$verdict', 'Accepted'] }, 1, 0] } } } },
  ], ProblemStat, (g) => ({
    updateOne: { filter: { slug: g._id }, update: { $max: { submissions: g.submissions, accepted: g.accepted } }, upsert: true },
  }))
  return { activity, problems }
}

module.exports = { backfillStats }
