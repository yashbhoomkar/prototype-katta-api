// tests: account deletion has one commit point (the user row); a retry finishes or abandons what was left
const { test } = require('node:test')
const assert = require('node:assert')
const path = require('path')
const os = require('os')
const { spawnSync } = require('child_process')
const User = require('../models/User')
const Session = require('../models/Session')
const Workspace = require('../models/Workspace')
const Progress = require('../models/Progress')
const Mark = require('../models/Mark')
const Note = require('../models/Note')
const Submission = require('../models/Submission')
const UserActivity = require('../models/UserActivity')
const PendingDeletion = require('../models/PendingDeletion')
const { deleteAccount, retryPendingDeletions } = require('../services/accountDeletion')
const { useDatabase } = require('./helpers')

useDatabase()

const HOUR = 60 * 60 * 1000

// a user with one row in every collection, so a deletion that misses a collection shows up
const seed = async (googleSub) => {
  const user = await User.create({ googleSub, email: `${googleSub}@example.com` })
  const now = new Date()
  await Session.create({ tokenHash: `hash-${googleSub}`, userId: user._id, expiresAt: new Date(now.getTime() + 60000) })
  await Workspace.create({ userId: user._id, problem: 'restaurant-search', updatedAt: now })
  await Progress.create({ userId: user._id, kind: 'article', slug: 'caching', status: 'read', at: now })
  // bookmarks and notes are the reader's own too
  await Mark.create({ userId: user._id, slug: 'restaurant-search', at: now })
  await Note.create({ userId: user._id, slug: 'restaurant-search', text: 'mine', updatedAt: now })
  // a queued submission (code and canvas of the reader) is personal data like the rest (JUDGE.md 9.2)
  await Submission.create({ userId: user._id, problem: 'restaurant-search', clientId: `00000000-0000-4000-8000-${String(user._id).slice(-12)}`, status: 'queued', pending: true, canvas: '{}', files: '{}', createdAt: now })
  // the heat map's counters are the reader's activity history, so they are personal data too
  await UserActivity.create({ userId: user._id, slot: new Date(0), submissions: 3, accepted: 1 })
  return user._id
}
const rowsOf = async (userId) =>
  (await User.countDocuments({ _id: userId })) + (await Session.countDocuments({ userId })) +
  (await Workspace.countDocuments({ userId })) + (await Progress.countDocuments({ userId })) +
  (await Mark.countDocuments({ userId })) + (await Note.countDocuments({ userId })) + (await Submission.countDocuments({ userId })) + (await UserActivity.countDocuments({ userId }))
const rejection = (message) => Promise.reject(Object.assign(new Error(message), { name: 'MongoServerError' }))

// Intent: a completed deletion removes every row, and its note stays through the grace period so a late save can still be swept
test('deleteAccount removes every row and keeps its note for the grace period', async () => {
  const id = await seed('g-a')
  await deleteAccount(id)
  assert.strictEqual(await rowsOf(id), 0)
  assert.strictEqual(await PendingDeletion.countDocuments({ userId: id }), 1)
})

// Intent: if the user delete (the commit) fails, nothing was deleted: the retry only drops the note and never touches the person's data, old or new
test('a failed user delete, then retry: note removed, the account and all data survive', async (t) => {
  const id = await seed('g-a')
  t.mock.method(User, 'deleteMany', () => rejection('user delete failed'))
  await assert.rejects(() => deleteAccount(id), /user delete failed/)
  t.mock.restoreAll()
  assert.strictEqual(await PendingDeletion.countDocuments({ userId: id }), 1)
  // work saved after the failure
  await Workspace.create({ userId: id, problem: 'order-status-updates', updatedAt: new Date() })

  assert.deepStrictEqual(await retryPendingDeletions({ minAgeMs: 0 }), { swept: 0, finished: 0, abandoned: 1 })
  assert.strictEqual(await PendingDeletion.countDocuments({}), 0)
  assert.strictEqual(await User.countDocuments({ _id: id }), 1)
  assert.strictEqual(await Session.countDocuments({ userId: id }), 1)
  assert.strictEqual(await Workspace.countDocuments({ userId: id }), 2)
  assert.strictEqual(await Progress.countDocuments({ userId: id }), 1)
})

// Intent: a cleanup step that fails after the commit does not fail deleteAccount; the retry finishes it, and the note stays because the grace period has not passed
test('a failed data delete after the commit, then retry: data gone, note kept inside the grace period', async (t) => {
  const id = await seed('g-a')
  t.mock.method(Workspace, 'deleteMany', () => rejection('disk full'))
  // after the commit a cleanup failure is logged, not thrown: the account is deleted and the retry finishes it
  const origError = console.error
  console.error = () => {}
  try {
    await deleteAccount(id)
  } finally {
    console.error = origError
  }
  t.mock.restoreAll()
  assert.strictEqual(await User.countDocuments({ _id: id }), 0)
  assert.strictEqual(await Workspace.countDocuments({ userId: id }), 1)

  assert.deepStrictEqual(await retryPendingDeletions({ minAgeMs: 0 }), { swept: 1, finished: 0, abandoned: 0 })
  assert.strictEqual(await rowsOf(id), 0)
  assert.strictEqual(await PendingDeletion.countDocuments({ userId: id }), 1)
})

// Intent: a row written by a save that landed after the sweep (and whose own cleanup failed) must still be removed while the note exists
test('an orphan workspace for a gone user with a note is swept by the retry', async () => {
  const id = await seed('g-a')
  await deleteAccount(id)
  await Workspace.create({ userId: id, problem: 'order-status-updates', updatedAt: new Date() })
  await retryPendingDeletions({ minAgeMs: 0 })
  assert.strictEqual(await Workspace.countDocuments({ userId: id }), 0)
})

// Intent: after the grace period nothing can still be writing, so the note itself is dropped (and not before), and each deletion is counted as finished once
test('a note older than the grace period with the user gone is removed, a younger one is kept', async () => {
  const old = await seed('g-old')
  const fresh = await seed('g-fresh')
  await deleteAccount(old)
  await deleteAccount(fresh)
  await PendingDeletion.updateOne({ userId: old }, { $set: { at: new Date(Date.now() - 25 * HOUR) } })

  // swept counts both gone users; finished counts only the note really removed, so one deletion is reported once, not on every run
  assert.deepStrictEqual(await retryPendingDeletions({ minAgeMs: 0 }), { swept: 2, finished: 1, abandoned: 0 })
  assert.deepStrictEqual(await retryPendingDeletions({ minAgeMs: 0 }), { swept: 1, finished: 0, abandoned: 0 })
  assert.strictEqual(await PendingDeletion.countDocuments({ userId: old }), 0)
  assert.strictEqual(await PendingDeletion.countDocuments({ userId: fresh }), 1)
})

// Intent: a deletion that started a moment ago may still be running, so the default retry must not touch a young note for a live user
test('a note for an existing user younger than the minimum age is untouched', async () => {
  const id = await seed('g-a')
  await PendingDeletion.create({ userId: id, at: new Date() })
  assert.deepStrictEqual(await retryPendingDeletions(), { swept: 0, finished: 0, abandoned: 0 })
  assert.strictEqual(await PendingDeletion.countDocuments({ userId: id }), 1)
  assert.strictEqual(await rowsOf(id), 8)
})

// Intent: the retry is batched and handles a mix at once: gone users swept, live users' notes dropped, a bystander untouched
test('retryPendingDeletions settles a mix of gone and live users in one run', async () => {
  const [gone1, gone2, live, bystander] = [await seed('g-1'), await seed('g-2'), await seed('g-3'), await seed('g-4')]
  await deleteAccount(gone1)
  await deleteAccount(gone2)
  await PendingDeletion.create({ userId: live, at: new Date() })
  assert.deepStrictEqual(await retryPendingDeletions({ minAgeMs: 0 }), { swept: 2, finished: 0, abandoned: 1 })
  assert.strictEqual(await rowsOf(gone1) + await rowsOf(gone2), 0)
  assert.strictEqual(await rowsOf(live), 8)
  assert.strictEqual(await rowsOf(bystander), 8)
})

// Intent: with no FRONTEND_ORIGIN the API would start but refuse every sign-in and write, so the server must exit at startup naming the variable
test('server.js exits at startup when FRONTEND_ORIGIN is missing', () => {
  const run = spawnSync(process.execPath, [path.join(__dirname, '..', 'server.js')], {
    // an empty temp dir as cwd so a developer's own .env file can't supply the variable; a minimal env for the other required ones
    cwd: os.tmpdir(),
    env: { PATH: process.env.PATH, GOOGLE_CLIENT_ID: 'x', SESSION_SECRET: 'x', MONGODB_URI: 'mongodb://127.0.0.1:1/x' },
    encoding: 'utf8',
    timeout: 20000,
  })
  assert.strictEqual(run.status, 1)
  assert.match(run.stderr, /Missing required environment variable: FRONTEND_ORIGIN/)
})

// Intent: a person who re-sends DELETE while the retry is running refreshes their note; the retry must not delete that fresh note, and the next run must sweep their leftovers
test('the retry does not delete a note that was refreshed after it read the users', async (t) => {
  const id = await seed('g-a')
  // an old note for a user who still exists: the retry will classify it as abandoned
  await PendingDeletion.create({ userId: id, at: new Date(Date.now() - HOUR) })
  const originalFind = User.find
  // the race: after the retry has read the users (A still exists), A re-sends DELETE, which refreshes the note and commits the user delete
  t.mock.method(User, 'find', (...args) => ({
    lean: async () => {
      const result = await originalFind.apply(User, args).lean()
      await PendingDeletion.updateOne({ userId: id }, { $set: { at: new Date() } })
      await User.deleteOne({ _id: id })
      return result
    },
  }))
  assert.deepStrictEqual(await retryPendingDeletions({ minAgeMs: 1000 }), { swept: 0, finished: 0, abandoned: 0 })
  t.mock.restoreAll()
  assert.strictEqual(await PendingDeletion.countDocuments({ userId: id }), 1)

  // a late save's row for the now-gone user, which only a surviving note lets the next run sweep
  await Workspace.create({ userId: id, problem: 'order-status-updates', updatedAt: new Date() })
  assert.deepStrictEqual(await retryPendingDeletions({ minAgeMs: 0 }), { swept: 1, finished: 0, abandoned: 0 })
  assert.strictEqual(await rowsOf(id), 0)
})

// Intent: a FRONTEND_ORIGIN that can never equal a browser's Origin must stop the server at startup, naming the variable but never printing the value
test('server.js exits at startup when FRONTEND_ORIGIN is not a valid origin', () => {
  for (const bad of ['localhost:5173', 'not a url secret-ish-value']) {
    const run = spawnSync(process.execPath, [path.join(__dirname, '..', 'server.js')], {
      // empty temp dir as cwd so a developer's .env can't interfere
      cwd: os.tmpdir(),
      env: { PATH: process.env.PATH, GOOGLE_CLIENT_ID: 'x', SESSION_SECRET: 'x', MONGODB_URI: 'mongodb://127.0.0.1:1/x', FRONTEND_ORIGIN: bad },
      encoding: 'utf8',
      timeout: 20000,
    })
    assert.strictEqual(run.status, 1)
    assert.match(run.stderr, /FRONTEND_ORIGIN is not a valid origin/)
    assert.ok(!run.stderr.includes(bad) && !run.stdout.includes(bad), 'the value must not be printed')
  }
})

// Intent: a list of addresses is read one by one, and one bad entry stops the start instead of locking out that address's readers
test('normaliseOrigins reads a comma-separated list and rejects it when any entry is unusable', () => {
  const { normaliseOrigins } = require('../config')
  assert.deepStrictEqual(normaliseOrigins('https://x.cc'), ['https://x.cc'])
  assert.deepStrictEqual(normaliseOrigins('https://X.cc/, https://y.cc'), ['https://x.cc', 'https://y.cc'])
  for (const bad of ['https://x.cc,', 'https://x.cc,nonsense']) assert.throws(() => normaliseOrigins(bad), /not a valid origin/)
})

// Intent: every spelling of the same origin must collapse to the exact form a browser sends, and unusable values must throw
test('normaliseOrigin collapses equivalent spellings and rejects unusable values', () => {
  const { normaliseOrigin } = require('../config')
  for (const same of ['https://x.cc', 'https://x.cc/', 'https://X.CC', 'https://x.cc:443', 'https://x.cc:443/path']) {
    assert.strictEqual(normaliseOrigin(same), 'https://x.cc')
  }
  assert.strictEqual(normaliseOrigin('http://localhost:5173/'), 'http://localhost:5173')
  for (const bad of ['', 'localhost:5173', 'file:///tmp', 'nonsense']) assert.throws(() => normaliseOrigin(bad), /not a valid origin/)
})
