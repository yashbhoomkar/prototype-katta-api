// service: the one fixed test user that a deployment with AUTH_DISABLED=renovate runs signed-in-only requests as
const User = require('../models/User')
const { TERMS_VERSION } = require('../config')

// googleSub carries a prefix that real Google subjects (all digits) can never have, so this row cannot collide with a person or be reached by a Google sign-in;
// the .invalid email domain is reserved and can never receive mail
const TEST_USER = { googleSub: 'test:katta-test', email: 'katta-test@test.invalid', name: 'katta-test' }

// called once at startup (after the User index exists), never per request: it finds or creates the row, marks it test: true, and returns it for the auth guards to hand out
// WHY an upsert with one retry: two API processes starting together can both try to insert; the loser gets a duplicate-key error (11000) and a second try finds the winner's row
// terms are recorded as accepted so the account looks like any signed-in reader's; $setOnInsert keeps createdAt from the first creation
const ensureTestUser = async () => {
  const upsert = () => User.findOneAndUpdate(
    { googleSub: TEST_USER.googleSub },
    {
      $set: { email: TEST_USER.email, name: TEST_USER.name, test: true, terms: { at: new Date(), version: TERMS_VERSION } },
      $setOnInsert: { createdAt: new Date(), lastLoginAt: new Date() },
    },
    { upsert: true, returnDocument: 'after' }
  )
  try {
    return await upsert()
  } catch (err) {
    if (err && err.code === 11000) return upsert()
    throw err
  }
}

module.exports = { ensureTestUser, TEST_USER }
