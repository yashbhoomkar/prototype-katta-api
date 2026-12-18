// service: the Accepted marks and the judge's convenience tick (JUDGE.md 9.2, 13). Accepted is read from the submissions, never stored on the reader's tick.
const Submission = require('../models/Submission')
const Progress = require('../models/Progress')
const { signedOutAfterWrite } = require('./accountDeletion')

// { <slug>: <time of the earliest Accepted> } for one reader, from one query on the (userId, verdict, problem, finishedAt) index (JUDGE.md 9.2)
// WHY a group and not a find: a reader may have many Accepted submissions of one problem (a retry for a better score), and the page wants one time each
// WHY min of finishedAt: the earliest is the Accepted mark's time, and it is the row trimming never deletes (controllers/submissionController.js)
// The same read with one more answer: which of those problems were only ever solved with the solution (every Accepted of it has solvedWithSolution), so the page can say
// "Solved with solution" instead of "Solved". WHY `clean` is a count in the same group and not a second query: it is one more number on rows the group already reads.
// A later clean Accepted makes the problem clean again: the honest mark is the best the reader has done, not the first thing they did.
// returns { at: Map slug -> time, assisted: Set of slugs }
const acceptedMarks = async (userId) => {
  const rows = await Submission.aggregate([
    { $match: { userId, verdict: 'Accepted' } },
    { $group: { _id: '$problem', at: { $min: '$finishedAt' }, clean: { $sum: { $cond: [{ $eq: ['$solvedWithSolution', true] }, 0, 1] } } } },
  ])
  return { at: new Map(rows.map((r) => [r._id, r.at])), assisted: new Set(rows.filter((r) => r.clean === 0).map((r) => r._id)) }
}

// the same for one problem, in one grouped read: the time of the earliest Accepted (null when the reader has none) and whether every Accepted of it was solved with the
// solution (a clean one later makes it false, as in acceptedMarks). WHY one read and not a lookup plus two existence checks: it is the problem page's single status read
const acceptedInfo = async (userId, problem) => {
  const [row] = await Submission.aggregate([
    { $match: { userId, verdict: 'Accepted', problem } },
    { $group: { _id: null, at: { $min: '$finishedAt' }, clean: { $sum: { $cond: [{ $eq: ['$solvedWithSolution', true] }, 0, 1] } } } },
  ])
  return { at: row ? row.at : null, assisted: !!row && row.clean === 0 }
}

// WHY only the first Accepted ticks: "Solved" stays the reader's own word (JUDGE.md 9.2), so a reader who unticked a problem is never re-ticked by a later Accepted;
// the earlier-Accepted lookup is the whole memory of that, and trimming never deletes the earliest Accepted row, so it cannot be forgotten
// WHY `status: { $ne: 'solved' }` with an upsert: no tick, or an `attempted` one, becomes solved in one write; a tick that is already solved matches nothing and the upsert's
// insert hits the unique (userId, kind, slug) index, which is the answer "already solved" and is ignored
// WHY signedOutAfterWrite: the same guard the progress routes use, write first and then check the user still exists, so an account deletion that committed
// during this write cannot leave a tick behind (a check before the write would leave a window)
// a failure is logged by name only and never thrown: the Accepted mark does not depend on the tick, and nothing re-applies it later
// WHY no tick for fromSolution: "Solved" is for a clean solve; an Accepted of a copied solution leaves the problem as it was and the page shows "Solved with solution"
// from the submissions instead. WHY `earlier` only counts clean Accepteds: a clean solve after a solution-assisted one is the reader's first real solve and must tick.
const tickSolvedIfFirst = async ({ userId, problem, submissionId, at, fromSolution = false }) => {
  try {
    if (fromSolution) return false
    const earlier = await Submission.exists({ userId, problem, verdict: 'Accepted', status: 'done', solvedWithSolution: { $ne: true }, _id: { $ne: submissionId } })
    if (earlier) return false
    try {
      await Progress.updateOne({ userId, kind: 'problem', slug: problem, status: { $ne: 'solved' } }, { $set: { status: 'solved', at } }, { upsert: true })
    } catch (err) {
      if (!err || err.code !== 11000) throw err
      return false
    }
    await signedOutAfterWrite(userId, () => Progress.deleteOne({ userId, kind: 'problem', slug: problem }))
    return true
  } catch (err) {
    console.error(`Ticking a problem solved after Accepted failed: ${err && err.name}`)
    return false
  }
}

module.exports = { acceptedMarks, acceptedInfo, tickSolvedIfFirst }
