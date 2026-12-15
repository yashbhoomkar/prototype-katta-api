// tests: account deletion is durable: a failed delete leaves a note, and the retry finishes it
const { test } = require('node:test')
const assert = require('node:assert')
const User = require('../models/User')
const Session = require('../models/Session')
const Workspace = require('../models/Workspace')
const Progress = require('../models/Progress')
const PendingDeletion = require('../models/PendingDeletion')
const { deleteAccount, retryPendingDeletions } = require('../services/accountDeletion')
const { useDatabase } = require('./helpers')

useDatabase()

// a user with one row in every collection, so a deletion that misses a collection shows up
const seed = async (googleSub) => {
  const user = await User.create({ googleSub, email: `${googleSub}@example.com` })
  const now = new Date()
  await Session.create({ tokenHash: `hash-${googleSub}`, userId: user._id, expiresAt: new Date(now.getTime() + 60000) })
  await Workspace.create({ userId: user._id, problem: 'restaurant-search', version: 1, updatedAt: now })
  await Progress.create({ userId: user._id, kind: 'article', slug: 'caching', status: 'read', at: now })
  return user._id
}
const rowsOf = async (userId) =>
  (await User.countDocuments({ _id: userId })) + (await Session.countDocuments({ userId })) +
  (await Workspace.countDocuments({ userId })) + (await Progress.countDocuments({ userId }))

// Intent: the normal path leaves nothing behind, including the note
test('deleteAccount removes every row and its pending note', async () => {
  const id = await seed('g-a')
  await deleteAccount(id)
  assert.strictEqual(await rowsOf(id), 0)
  assert.strictEqual(await PendingDeletion.countDocuments({}), 0)
})

// Intent: a data delete that fails once must leave the note (the user row is already gone), and the retry must finish the job and clear the note
test('a failed data delete leaves a pending note, and retryPendingDeletions finishes it', async (t) => {
  const id = await seed('g-a')
  const original = Workspace.deleteMany
  let failed = false
  t.mock.method(Workspace, 'deleteMany', function (...args) {
    if (!failed) {
      failed = true
      return Promise.reject(Object.assign(new Error('disk full'), { name: 'MongoServerError' }))
    }
    return original.apply(this, args)
  })

  await assert.rejects(() => deleteAccount(id), /disk full/)
  assert.strictEqual(await PendingDeletion.countDocuments({ userId: id }), 1)
  // sign-in is already gone, only data remains
  assert.strictEqual(await User.countDocuments({ _id: id }), 0)
  assert.strictEqual(await Workspace.countDocuments({ userId: id }), 1)

  assert.strictEqual(await retryPendingDeletions({ minAgeMs: 0 }), 1)
  assert.strictEqual(await rowsOf(id), 0)
  assert.strictEqual(await PendingDeletion.countDocuments({}), 0)
  // nothing pending now, so a second run does nothing
  assert.strictEqual(await retryPendingDeletions({ minAgeMs: 0 }), 0)
})

// Intent: the retry is batched and must clear several users at once without touching anyone else
test('retryPendingDeletions clears many pending users and leaves other users alone', async () => {
  const [a, b, keep] = [await seed('g-a'), await seed('g-b'), await seed('g-keep')]
  await PendingDeletion.create([{ userId: a, at: new Date() }, { userId: b, at: new Date() }])
  assert.strictEqual(await retryPendingDeletions({ minAgeMs: 0 }), 2)
  assert.strictEqual(await rowsOf(a) + await rowsOf(b), 0)
  assert.strictEqual(await rowsOf(keep), 4)
  assert.strictEqual(await PendingDeletion.countDocuments({}), 0)
})

// Intent: a deletion that started a moment ago may still be running, so the default retry must not touch it
test('retryPendingDeletions leaves a note younger than the minimum age alone', async () => {
  const id = await seed('g-a')
  await PendingDeletion.create({ userId: id, at: new Date() })
  assert.strictEqual(await retryPendingDeletions(), 0)
  assert.strictEqual(await rowsOf(id), 4)
})

// Intent: if the user row survives a failed stop-access step, nothing was deleted: the call fails, no note is left for the hourly retry to act on later, and the account still works
test('a failed user delete with the user still present leaves no note and the account intact', async (t) => {
  const id = await seed('g-a')
  t.mock.method(User, 'deleteMany', () => Promise.reject(Object.assign(new Error('user delete failed'), { name: 'MongoServerError' })))

  await assert.rejects(() => deleteAccount(id), /user delete failed/)
  assert.strictEqual(await PendingDeletion.countDocuments({}), 0)
  assert.strictEqual(await User.countDocuments({ _id: id }), 1)
  // work saved after the failure must survive the retry, which now has nothing to retry
  await Workspace.create({ userId: id, problem: 'order-status-updates', version: 1, updatedAt: new Date() })
  assert.strictEqual(await retryPendingDeletions({ minAgeMs: 0 }), 0)
  assert.strictEqual(await Workspace.countDocuments({ userId: id, problem: 'order-status-updates' }), 1)
})

// Intent: if the user row is already gone when the sessions delete fails, the deletion is committed: the note stays and the retry finishes it
test('a failed session delete after the user is gone keeps the note, and the retry finishes', async (t) => {
  const id = await seed('g-a')
  const original = Session.deleteMany
  let failed = false
  t.mock.method(Session, 'deleteMany', function (...args) {
    if (!failed) {
      failed = true
      return Promise.reject(Object.assign(new Error('session delete failed'), { name: 'MongoServerError' }))
    }
    return original.apply(this, args)
  })

  await assert.rejects(() => deleteAccount(id), /session delete failed/)
  assert.strictEqual(await User.countDocuments({ _id: id }), 0)
  assert.strictEqual(await PendingDeletion.countDocuments({ userId: id }), 1)
  // the data steps never ran, so everything but the user is still there
  assert.strictEqual(await Workspace.countDocuments({ userId: id }), 1)

  assert.strictEqual(await retryPendingDeletions({ minAgeMs: 0 }), 1)
  assert.strictEqual(await rowsOf(id), 0)
  assert.strictEqual(await PendingDeletion.countDocuments({}), 0)
})
