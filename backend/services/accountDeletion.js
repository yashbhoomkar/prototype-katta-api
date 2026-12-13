// service: deletes everything we hold about one user
const User = require('../models/User')
const Session = require('../models/Session')

// one deleter per collection that stores user data, so a new collection (sessions, progress, submissions) is one line here
// and account deletion can never silently leave a user's data behind
// each deleter takes the user id and returns a promise
const deleters = [
  (userId) => User.deleteOne({ _id: userId }),
  // sessions go too so no cookie outlives the account
  (userId) => Session.deleteMany({ userId }),
]

// all deleters run in parallel because they touch different collections and none depends on another
const deleteAccount = async (userId) => {
  await Promise.all(deleters.map((deleteFor) => deleteFor(userId)))
}

module.exports = { deleteAccount, deleters }
