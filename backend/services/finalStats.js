// service: the counters of finished submissions: the per-reader activity behind the heat map and the profile's rate, bumped by the HLD and LLD judges' Submit (never on
// Run), and the per-problem totals behind the acceptance column, which only the old judge and the backfill wrote and which are read as they are.
const ProblemStat = require('../models/ProblemStat')
const UserActivity = require('../models/UserActivity')
const { slotOf } = require('../models/UserActivity')

// A finished Submit of the HLD or LLD judge lights the reader's heat-map day and counts in their streak and rate. A pass counts
// as accepted. Called once per Submit by the write that ended it. The per-problem acceptance column is not touched.
// row needs userId and createdAt. WHY never thrown: the verdict must not depend on a counter
const recordSubmitDay = async (row, { passed, unjudged = false }, log = console.error) => {
  try {
    await UserActivity.updateOne({ userId: row.userId, slot: slotOf(row.createdAt) }, { $inc: { submissions: 1, accepted: passed ? 1 : 0, unjudged: unjudged ? 1 : 0 } }, { upsert: true })
  } catch (err) {
    log(`Recording submission stats failed: ${err && err.name}`)
  }
}
// WHY here: a Submit that finishes while its account is being deleted must take the counter it just wrote with it
const forgetSubmitDays = (userIds) => UserActivity.deleteMany({ userId: { $in: userIds } })

// WHY one batched read for the whole list: a list request must not cost a query per problem; the collection holds one tiny row per problem
// returns a Map slug -> { submissions, accepted }; a problem nobody has submitted to is simply absent
const readProblemStats = async () => {
  const rows = await ProblemStat.find({}, { _id: 0, slug: 1, submissions: 1, accepted: 1 }).lean()
  return new Map(rows.map((r) => [r.slug, r]))
}

// the detail page's single read: one lookup by the unique slug index; null when nobody has submitted
const readProblemStat = (slug) => ProblemStat.findOne({ slug }, { _id: 0, submissions: 1, accepted: 1 }).lean()

// WHY null and not 0: "no submissions yet" and "0% accepted" are different statements, and the table shows a dash for the first
// 0-100 with one decimal, as the list shows it
const acceptanceOf = (stat) => (stat && stat.submissions >= 1 ? Math.round((stat.accepted / stat.submissions) * 1000) / 10 : null)

module.exports = { recordSubmitDay, forgetSubmitDays, readProblemStats, readProblemStat, acceptanceOf }
