// service: deletes everything we hold about one user
const User = require('../models/User')
const Session = require('../models/Session')
const Workspace = require('../models/Workspace')
const Progress = require('../models/Progress')
const PendingDeletion = require('../models/PendingDeletion')

// one deleter per collection that stores user data, so a new collection (sessions, progress, submissions) is one line here
// and account deletion can never silently leave a user's data behind
// each takes an array of user ids (one id for a normal delete, many for the retry, so the retry is one query per collection)
// and returns a promise; stopsAccess marks the rows that let a request sign in, which must go first
// PendingDeletion is deliberately not in this list: it must outlive the data deleters, so deleteAccount removes it itself, last
const deleters = [
  { stopsAccess: true, deleteFor: (ids) => User.deleteMany({ _id: { $in: ids } }) },
  // sessions go too so no cookie outlives the account
  { stopsAccess: true, deleteFor: (ids) => Session.deleteMany({ userId: { $in: ids } }) },
  // the reader's saved work and ticks are personal data, so they go with the account
  { stopsAccess: false, deleteFor: (ids) => Workspace.deleteMany({ userId: { $in: ids } }) },
  { stopsAccess: false, deleteFor: (ids) => Progress.deleteMany({ userId: { $in: ids } }) },
]

// the order is what closes the race with a save that is already running (see controllers/workspaceController.js):
// 1. note the deletion, so a crash from here on is finished later;
// 2. remove sign-in (user, sessions), so no new request can authenticate;
// 3. remove the data, in parallel because the collections are independent;
// 4. drop the note, only now that nothing is left.
// a save that wrote after step 3 sees the user is gone (it checks after writing) and removes its own rows
// if a step throws, the note stays and the error goes up to the caller as before
const runDeleters = async (ids) => {
  await Promise.all(deleters.filter((d) => d.stopsAccess).map((d) => d.deleteFor(ids)))
  await Promise.all(deleters.filter((d) => !d.stopsAccess).map((d) => d.deleteFor(ids)))
}

// the stop-access step is settled in full (allSettled, not all) before judging it, so "did the user row go?" is asked only after
// the user delete has finished either way; with all, a failing session delete could report while the user delete was still in flight
const deleteAccount = async (userId) => {
  await PendingDeletion.updateOne({ userId }, { $setOnInsert: { at: new Date() } }, { upsert: true })
  const results = await Promise.allSettled(deleters.filter((d) => d.stopsAccess).map((d) => d.deleteFor([userId])))
  const failed = results.find((r) => r.status === 'rejected')
  if (failed) {
    // WHY: if the user row survived, nothing was deleted and the person can keep using the account, so the request fails (500)
    // and the note must go; left behind, the hourly retry would later delete work they saved after this failure
    // if the row is gone the deletion is committed, so the note stays and the retry finishes it
    // an error in this check counts as "gone": keeping the note is the safe side for the person's data
    const survived = await userExists(userId).catch(() => false)
    if (survived) {
      await PendingDeletion.deleteOne({ userId }).catch((err) => console.error(`Removing a pending deletion note failed: ${err && err.name}`))
    }
    throw failed.reason
  }
  await Promise.all(deleters.filter((d) => !d.stopsAccess).map((d) => d.deleteFor([userId])))
  await PendingDeletion.deleteOne({ userId })
}

// finishes deletions that never completed (a crash, or a database error halfway); safe to run any time because every delete is idempotent
// minAgeMs leaves alone a deletion that started a moment ago and is probably still running; injectable so a test can use 0
// batched: one find, then one deleteMany per collection over all ids, not a query per user
// all-or-nothing per run: if any collection fails, every note stays and the next run tries again
// returns how many deletions it finished
const retryPendingDeletions = async ({ minAgeMs = 5 * 60 * 1000 } = {}) => {
  const pending = await PendingDeletion.find({ at: { $lte: new Date(Date.now() - minAgeMs) } }, { userId: 1, _id: 0 }).lean()
  if (pending.length === 0) return 0
  const ids = pending.map((p) => p.userId)
  await runDeleters(ids)
  await PendingDeletion.deleteMany({ userId: { $in: ids } })
  return ids.length
}

// the save routes call this after every write: if the user was deleted meanwhile, they clean up what they just wrote
// one query by the _id index; it runs after the write (not before), because the deletion removes the user before the data,
// so either this sees the user (and the deletion's data sweep comes later and removes the row) or it doesn't (and the caller removes it)
const userExists = async (userId) => !!(await User.exists({ _id: userId }))

module.exports = { deleteAccount, retryPendingDeletions, userExists, deleters }
