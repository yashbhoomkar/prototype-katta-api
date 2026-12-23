// service: the old judge's Accepted and design marks, read from the stored submissions (never from the reader's tick). Nothing adds to them any more; they stay the reader's.
// Used by controllers/progressController.js (the marks on the progress reads).
const Submission = require('../models/Submission')

// { <slug>: <time of the earliest Accepted> } for one reader, from one query on the (userId, verdict, problem, finishedAt) index (JUDGE.md 9.2)
// WHY a group and not a find: a reader may have many Accepted submissions of one problem (a retry for a better score), and the page wants one time each
// WHY min of finishedAt: the earliest is the Accepted mark's time
// The one group behind both marks reads: per problem, the time of the earliest Accepted of any kind and of the earliest clean one (an Accepted not solved with the solution).
// WHY the mark's time is the earliest clean Accepted when there is one: the honest mark is the best the reader has done, so a clean solve on Friday after an assisted one on Monday
// is "Solved" on Friday (the day the Solved tick is made), not on Monday. $min ignores null, so an assisted row adds nothing to cleanAt.
const GROUP_MARKS = {
  at: { $min: '$finishedAt' },
  cleanAt: { $min: { $cond: [{ $eq: ['$solvedWithSolution', true] }, null, '$finishedAt'] } },
}
// the verdicts that pass the design half (JUDGE.md 5.7, 9.2)
const HLD_VERDICTS = ['Design Accepted', 'Accepted']
// one grouped row as a mark: the earliest clean Accepted if there is one, else the earliest of any kind, marked assisted
const markOf = (r) => ({ at: r.cleanAt || r.at, assisted: !r.cleanAt })

// returns { at: Map slug -> time, assisted: Set of slugs }, where assisted holds the problems whose every Accepted was solved with the solution, so the page can say
// "Solved with solution" instead of "Solved". WHY both answers from one group: it is one more number on rows the group already reads.
const acceptedMarks = async (userId) => {
  const rows = await Submission.aggregate([
    { $match: { userId, verdict: 'Accepted' } },
    { $group: { _id: '$problem', ...GROUP_MARKS } },
  ])
  return { at: new Map(rows.map((r) => [r._id, markOf(r).at])), assisted: new Set(rows.filter((r) => markOf(r).assisted).map((r) => r._id)) }
}

// the same for one problem, in one grouped read: the mark's time (null when the reader has none) and whether it is "with solution". WHY one read and not a lookup plus two
// existence checks: it is the problem page's single status read
const acceptedInfo = async (userId, problem) => {
  const [row] = await Submission.aggregate([
    { $match: { userId, verdict: 'Accepted', problem } },
    { $group: { _id: null, ...GROUP_MARKS } },
  ])
  return row ? markOf(row) : { at: null, assisted: false }
}

// { <slug>: <time of the earliest Design Accepted or Accepted> } for one reader: the HLD mark (the design button's green tick), kept apart from the Accepted marks above
// WHY Accepted counts too: a reader who got the code Accepted has certainly passed the design, even if they never pressed the design button
// WHY the same index: the (userId, verdict, problem, finishedAt) prefix covers a $in on verdict, so no row is read
const hldMarks = async (userId) => {
  const rows = await Submission.aggregate([
    { $match: { userId, verdict: { $in: HLD_VERDICTS } } },
    { $group: { _id: '$problem', at: { $min: '$finishedAt' } } },
  ])
  return new Map(rows.map((r) => [r._id, r.at]))
}

// the same for one problem: the time, or null when the reader has no design pass yet
const hldAcceptedAt = async (userId, problem) => {
  const [row] = await Submission.aggregate([
    { $match: { userId, verdict: { $in: HLD_VERDICTS }, problem } },
    { $group: { _id: null, at: { $min: '$finishedAt' } } },
  ])
  return row ? row.at : null
}

module.exports = { acceptedMarks, acceptedInfo, hldMarks, hldAcceptedAt }
