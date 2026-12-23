// service: the counters of finished submissions (never of a Run): the per-reader activity behind the heat map and the profile's rate, bumped by the HLD and LLD
// judges' Submit, and the per-problem totals behind the acceptance column, bumped by Submit for LLD, the one that solves a problem, on top of the old judge's.
const ProblemStat = require('../models/ProblemStat')
const UserActivity = require('../models/UserActivity')
const { slotOf } = require('../models/UserActivity')

// A finished Submit of the HLD or LLD judge lights the reader's heat-map day and counts in their streak and rate. A pass counts
// as accepted. Called once per Submit by the write that ended it.
// row needs userId and createdAt. WHY never thrown: the verdict must not depend on a counter
const recordSubmitDay = async (row, { passed, unjudged = false }, log = console.error) => {
  try {
    await UserActivity.updateOne({ userId: row.userId, slot: slotOf(row.createdAt) }, { $inc: { submissions: 1, accepted: passed ? 1 : 0, unjudged: unjudged ? 1 : 0 } }, { upsert: true })
  } catch (err) {
    log(`Recording submission stats failed: ${err && err.name}`)
  }
}
// One more Submit for LLD in a problem's acceptance column. WHY only LLD: an HLD pass is halfway, not a solved problem. Called once per Submit, as recordSubmitDay
const recordProblemSubmit = async (slug, passed, log = console.error) => {
  try {
    await ProblemStat.updateOne({ slug }, { $inc: { submissions: 1, accepted: passed ? 1 : 0 } }, { upsert: true })
  } catch (err) {
    // WHY swallowed: as above, a counter must never cost a reader their verdict
    log(`Recording problem stats failed: ${err && err.name}`)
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

module.exports = { recordSubmitDay, recordProblemSubmit, forgetSubmitDays, readProblemStats, readProblemStat, acceptanceOf }
