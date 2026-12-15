// service: deletes everything we hold about one user
const User = require('../models/User')
const Session = require('../models/Session')
const Workspace = require('../models/Workspace')
const Progress = require('../models/Progress')

// the wait before the second sweep: long enough for a request that was already past sign-in when the delete came to finish its write
const DEFAULT_SWEEP_DELAY_MS = 10 * 1000

// one deleter per collection that stores user data, so a new collection (sessions, progress, submissions) is one line here
// and account deletion can never silently leave a user's data behind
// each takes the user id and returns a promise; stopsAccess marks the rows that let a request sign in, which must go first
const deleters = [
  { stopsAccess: true, deleteFor: (userId) => User.deleteOne({ _id: userId }) },
  // sessions go too so no cookie outlives the account
  { stopsAccess: true, deleteFor: (userId) => Session.deleteMany({ userId }) },
  // the reader's saved work and ticks are personal data, so they go with the account
  { stopsAccess: false, deleteFor: (userId) => Workspace.deleteMany({ userId }) },
  { stopsAccess: false, deleteFor: (userId) => Progress.deleteMany({ userId }) },
]

// WHY: an autosave that passed sign-in just before the delete can still be writing, and its row would land after the sweep
// so: (1) remove sign-in first, so no new request can authenticate; (2) delete the data, in parallel because the collections
// are independent; (3) sweep the data once more after a delay to catch those in-flight writes
// sweepDelayMs is injectable so a test can use a short one
const deleteAccount = async (userId, { sweepDelayMs = DEFAULT_SWEEP_DELAY_MS } = {}) => {
  const access = deleters.filter((d) => d.stopsAccess)
  const data = deleters.filter((d) => !d.stopsAccess)
  const run = (list) => Promise.all(list.map((d) => d.deleteFor(userId)))

  await run(access)
  await run(data)
  // unref so a pending sweep never keeps the process alive at shutdown; the user already got their answer, so a failure here
  // is only logged, by error name, because a driver message could carry the user id or filter
  setTimeout(() => run(data).catch((err) => console.error(`Account deletion sweep failed: ${err && err.name}`)), sweepDelayMs).unref()
}

module.exports = { deleteAccount, deleters }
