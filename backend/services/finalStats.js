// service: the counters that are bumped when a submission reaches its FINAL verdict (never on Run, never while queued or running):
// the per-problem totals behind the acceptance column and the per-reader activity behind the heat map and the profile's rate.
const ProblemStat = require('../models/ProblemStat')
const UserActivity = require('../models/UserActivity')
const { slotOf } = require('../models/UserActivity')

// WHY these two are not the reader's: the judge failing or timing out says nothing about their design, so it must not lower any acceptance rate
const NOT_THE_READERS = new Set(['Judge Timeout', 'Judge Error'])

// Called once per row, by the one write that really ended it (the attempt-guarded update in services/judgeQueue.js), and only when that write changed the row:
// that guard is what stops a retry, a late runner answer or a second watchdog pass from counting the same submission twice.
// Two single atomic upserts with $inc (no read-modify-write), started together; the problem counter is skipped for the judge's own failures.
// WHY never thrown: the row is already finished and the reader's verdict must not depend on a counter; a lost bump is logged by error name only (never the
// reader's code) and the backfill (scripts/backfill-stats.js) repairs it, because it only ever raises a counter to what the rows show.
// row needs userId, problem and createdAt (the claimed row has them all); log is injectable so a test can see a failure
// WHY an Accepted of a design copied from the solution is counted apart: it is not a clean solve, so it must not raise the problem's acceptance rate, light a heat-map day
// or extend a streak (the streak counts days with `submissions`); it still shows as `assisted`, so nothing the reader did is lost. A failed attempt that was started
// from the solution is an ordinary attempt and counts as one.
const recordFinal = async (row, verdict, log = console.error) => {
  const assisted = verdict === 'Accepted' && row.fromSolution === true
  const accepted = verdict === 'Accepted' && !assisted ? 1 : 0
  const unjudged = NOT_THE_READERS.has(verdict) ? 1 : 0
  try {
    await Promise.all([
      UserActivity.updateOne({ userId: row.userId, slot: slotOf(row.createdAt) }, { $inc: assisted ? { assisted: 1 } : { submissions: 1, accepted, unjudged } }, { upsert: true }),
      unjudged || assisted ? null : ProblemStat.updateOne({ slug: row.problem }, { $inc: { submissions: 1, accepted } }, { upsert: true }),
    ])
  } catch (err) {
    log(`Recording submission stats failed: ${err && err.name}`)
  }
}

// A finished Submit of the HLD or LLD judge lights the reader's heat-map day and counts in their streak and rate, like one of the old judge's. A pass counts
// as accepted. Called once per Submit by the write that ended it. The per-problem acceptance column stays the old judge's.
// row needs userId and createdAt. WHY never thrown, as above: the verdict must not depend on a counter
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

module.exports = { recordFinal, recordSubmitDay, forgetSubmitDays, readProblemStats, readProblemStat, acceptanceOf, NOT_THE_READERS }
