// service: deletes everything we hold about one user
const User = require('../models/User')
const Session = require('../models/Session')
const Workspace = require('../models/Workspace')
const Progress = require('../models/Progress')
const Mark = require('../models/Mark')
const Note = require('../models/Note')
const Submission = require('../models/Submission')
const UserActivity = require('../models/UserActivity')
const PendingDeletion = require('../models/PendingDeletion')
const EarlierWork = require('../models/EarlierWork')
const hldSubmissions = require('../judge2/hld/submit/repo')
const hldGates = require('../gates/hldPassed')
const lldSubmissions = require('../judge2/lld/submit/repo')

// one deleter per collection that stores user data, so a new collection (sessions, progress, submissions) is one line here
// and account deletion can never silently leave a user's data behind
// each takes an array of user ids (one id for a normal delete, many for the retry, so the retry is one query per collection)
// and returns a promise
// commit marks the one deleter that IS the deletion: once the user row is gone the account is deleted and everything else is
// cleanup that may be repeated until it works; it must be first in the list and the only one marked
// PendingDeletion is deliberately not in this list: it is the retry's own bookkeeping, not user data
const deleters = [
  { commit: true, deleteFor: (ids) => User.deleteMany({ _id: { $in: ids } }) },
  // sessions go too so no cookie outlives the account
  { commit: false, deleteFor: (ids) => Session.deleteMany({ userId: { $in: ids } }) },
  // the reader's saved work and ticks are personal data, so they go with the account
  { commit: false, deleteFor: (ids) => Workspace.deleteMany({ userId: { $in: ids } }) },
  { commit: false, deleteFor: (ids) => Progress.deleteMany({ userId: { $in: ids } }) },
  // bookmarks show what the reader cares about and notes are their own writing, so both go too
  { commit: false, deleteFor: (ids) => Mark.deleteMany({ userId: { $in: ids } }) },
  { commit: false, deleteFor: (ids) => Note.deleteMany({ userId: { $in: ids } }) },
  // the submissions hold the reader's code and canvas, so they go too (JUDGE.md 9.2)
  { commit: false, deleteFor: (ids) => Submission.deleteMany({ userId: { $in: ids } }) },
  // the heat map's per-slot counters are the reader's activity history, so they go too; the per-problem totals (ProblemStat) are anonymous sums with no user in them and stay
  { commit: false, deleteFor: (ids) => UserActivity.deleteMany({ userId: { $in: ids } }) },
  // the HLD judge's own results and the "HLD passed" records are the reader's work and history too (21 section 8: its own storage, so its own line here)
  { commit: false, deleteFor: (ids) => hldSubmissions.deleteForUsers(ids) },
  { commit: false, deleteFor: (ids) => hldGates.deleteForUsers(ids) },
  // the LLD judge's submissions (the reader's code while one is pending) and Solved marks
  { commit: false, deleteFor: (ids) => lldSubmissions.deleteForUsers(ids) },
  // work carried over by the account merge is the reader's own writing and code, so it goes too
  { commit: false, deleteFor: (ids) => EarlierWork.deleteMany({ userId: { $in: ids } }) },
]
// WHY a hook: a run already in flight on a runner belongs to a reader who no longer exists; the queue (judge2/lld/submit/queue.js) is registered here so the runner is freed
// at once and not after its 30 s (JUDGE.md 9.2). Kept as a list so this file does not import the queue (the queue imports this file); a hook that throws is only logged,
// because the deletion has already committed
const deletionHooks = []
const onAccountDeleted = (fn) => deletionHooks.push(fn)
const commitDeleter = deleters.find((d) => d.commit)
// the cleanup deleters, in parallel because the collections are independent
const cleanup = (ids) => Promise.all(deleters.filter((d) => !d.commit).map((d) => d.deleteFor(ids)))

// WHY one commit point: whether a deletion "happened" must not depend on cleanup steps that can themselves fail, so it is defined as
// "the user row is gone". Before that nothing has been deleted and a failure just means "try again"; after it, the retry finishes
// the cleanup however many times it takes
// 1. note the attempt (at is refreshed on a repeat attempt, so the retry doesn't mistake a live attempt for an old failed one);
// 2. delete the user row: the commit, after which no new request can sign in;
// 3. delete sessions and data;
// the note is NOT removed at the end: it stays through a grace period so the retry sweeps rows a late save may still write
// a failure before or at the commit is rethrown (a 500, nothing deleted, safe to repeat); the retry works out from the user row which case it was
// a failure after the commit is NOT rethrown: the account is deleted, so the caller should get its success (204, cookie cleared) and
// the person is not told to retry something that already happened; the leftover rows are logged by error name only and the retry,
// which the surviving note guarantees, finishes them
const deleteAccount = async (userId) => {
  await PendingDeletion.updateOne({ userId }, { $set: { at: new Date() } }, { upsert: true })
  await commitDeleter.deleteFor([userId])
  for (const hook of deletionHooks) {
    try {
      hook(userId)
    } catch (err) {
      console.error(`Account deletion hook failed: ${err && err.name}`)
    }
  }
  try {
    await cleanup([userId])
  } catch (err) {
    console.error(`Account cleanup after deletion failed, the retry will finish it: ${err && err.name}`)
  }
}

// the one job of this function is to settle every note, in a few batched queries however many there are
// it splits the notes by the only fact that matters, whether the user row exists:
// - user gone: the deletion committed; sweep sessions and data for all of them (idempotent and cheap, and it also removes an orphan
//   row from a save that landed after the first sweep); the note is dropped only after graceMs, so late saves are still swept
// - user exists and the note is older than minAgeMs: the deletion never committed (the delete failed or the process died first),
//   so only the note goes; the person's data is never touched, including work saved after the failure
// - user exists and the note is young: a deletion may be running right now, so leave it
// minAgeMs and graceMs are injectable so tests need not wait; returns counts { swept, finished, abandoned } for the log
const retryPendingDeletions = async ({ minAgeMs = 5 * 60 * 1000, graceMs = 24 * 60 * 60 * 1000 } = {}) => {
  const now = Date.now()
  const notes = await PendingDeletion.find({}).lean()
  if (notes.length === 0) return { swept: 0, finished: 0, abandoned: 0 }

  // one query for all of them, then Set lookups, not a query per user
  const existing = new Set((await User.find({ _id: { $in: notes.map((n) => n.userId) } }, { _id: 1 }).lean()).map((u) => String(u._id)))
  const gone = notes.filter((n) => !existing.has(String(n.userId)))
  const abandonedIds = notes.filter((n) => existing.has(String(n.userId)) && n.at.getTime() <= now - minAgeMs).map((n) => n.userId)

  // WHY the age condition: between the reads above and this delete, a person can re-send DELETE, which refreshes the note's at and
  // commits the user row; removing that fresh note by userId alone would lose the record the retry needs for their cleanup, and any
  // rows left behind would be orphaned for good; a refreshed note is younger than the cutoff, so it no longer matches and survives
  // (the next run then sees the user gone and sweeps); the count is what was really deleted, not what was planned
  let abandoned = 0
  if (abandonedIds.length) {
    const result = await PendingDeletion.deleteMany({ userId: { $in: abandonedIds }, at: { $lte: new Date(now - minAgeMs) } })
    abandoned = result.deletedCount
  }
  let finished = 0
  if (gone.length) {
    await cleanup(gone.map((n) => n.userId))
    // no age race here: a gone user can't send a request, so nothing can refresh these notes between the read and the delete
    const expired = gone.filter((n) => n.at.getTime() <= now - graceMs)
    if (expired.length) finished = (await PendingDeletion.deleteMany({ userId: { $in: expired.map((n) => n.userId) } })).deletedCount
  }
  // swept = users whose leftovers were cleaned this run (the same user again on every run during the grace period);
  // finished = deletions whose note was really removed, so each deletion counts once, which is what a log line should report
  return { swept: gone.length, finished, abandoned }
}

// the save routes call this after every write: if the user was deleted meanwhile, they clean up what they just wrote
// one query by the _id index; it runs after the write (not before), so it sees any deletion that committed before the write finished
const userExists = async (userId) => !!(await User.exists({ _id: userId }))

// the shared post-write guard of the save routes; returns true when the caller must answer 401 "Signed out"
// removeOwnRows deletes the rows the request just wrote; it is the fast path, not the guarantee: the retry sweeps anything left
// for the grace period, so a failed cleanup is logged by error name only and still answers 401 (the account is confirmed gone)
// a failed existence check is treated as "account is live" (false): the write already succeeded, and a 500 would make a first-save
// client retry with version 0 and hit a 409 against its own content; if the account was in fact gone, the retry sweeps the row
// within the grace period, so nothing is kept longer than that
const signedOutAfterWrite = async (userId, removeOwnRows) => {
  try {
    if (await userExists(userId)) return false
  } catch (err) {
    console.error(`Post-write account check failed, treating the account as live: ${err && err.name}`)
    return false
  }
  try {
    await removeOwnRows()
  } catch (err) {
    console.error(`Post-write cleanup failed: ${err && err.name}`)
  }
  return true
}

module.exports = { onAccountDeleted, deleteAccount, retryPendingDeletions, userExists, signedOutAfterWrite, deleters }
