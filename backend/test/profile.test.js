// tests: GET /v1/me/activity (the heat map's data) and GET /v1/me/profile-stats, with an in-memory MongoDB; the clock is pinned so "today" never depends on when the suite runs
const { test } = require('node:test')
const assert = require('node:assert')
const crypto = require('crypto')
const mongoose = require('mongoose')
const Submission = require('../models/Submission')
const Progress = require('../models/Progress')
const User = require('../models/User')
const UserActivity = require('../models/UserActivity')
const { backfillStats } = require('../services/statsBackfill')
const { parseTimeZone, windowFor, streaks, addDays } = require('../services/activity')
const { problemStore, useDatabase, serveApp, signIn, call } = require('./helpers')

const servers = useDatabase()

// 12:00 UTC on 18 Dec 2026: the same calendar day in every zone from UTC-12 to UTC+11, so the default window is easy to state
const NOW = Date.parse('2026-12-18T12:00:00Z')
const serve = (options) => serveApp(servers, { now: () => NOW, ...options })

const EASY = 'order-status-updates'
const MEDIUM = 'restaurant-search'
const userOf = (credential = 'good') => User.findOne({ email: `${credential}@example.com` }).lean()
const activity = async (url, cookie, query = '') => call(url, 'GET', `/activity${query}`, { cookie })
const stats = async (url, cookie) => (await call(url, 'GET', '/profile-stats', { cookie })).json()

// a finished row at an instant, the way the judge leaves it (canvas and files are placeholders: the profile never reads them)
const row = (userId, at, extra = {}) => ({
  userId, problem: EASY, clientId: crypto.randomUUID(), status: 'done', canvas: '{}', files: '{}', verdict: 'Wrong Answer',
  createdAt: new Date(at), finishedAt: new Date(Date.parse(at) + 1000), ...extra,
})
// WHY the backfill is the seeder: the heat map and the rate read the counters (models/UserActivity.js), and the backfill is the one tool that builds them from rows, so
// every seeded row is also a test of it; the live write path has its own tests (submissionStats.test.js)
const settle = async () => backfillStats()
const seed = async (userId, ats, extra) => {
  await Submission.insertMany(ats.map((at) => row(userId, at, extra)))
  await settle()
}

// ---- the guards ----

// Intent: the heat map is a person's own history, so a signed-out caller gets nothing and a cross-site page cannot read it with the reader's cookie
test('both profile routes are 401 when signed out and never cached', async () => {
  const url = await serve()
  for (const route of ['/activity', '/profile-stats']) assert.strictEqual((await call(url, 'GET', route)).status, 401)
  const cookie = await signIn(url)
  for (const route of ['/activity', '/profile-stats']) assert.match((await call(url, 'GET', route, { cookie })).headers.get('cache-control'), /no-store/)
})

// ---- GET /me/activity ----

// Intent: a new reader's page must render an empty map, not fail on a missing shape; the default window is the 365 days ending today
test('a reader with no submissions gets the empty shape over the last 365 days', async () => {
  const url = await serve()
  const cookie = await signIn(url)
  assert.deepStrictEqual(await (await activity(url, cookie)).json(), {
    from: '2025-12-19', to: '2026-12-18', days: [],
    totals: { submissions: 0, activeDays: 0, maxStreak: 0, currentStreak: 0 },
  })
})

// Intent: counts per day split submissions and accepted, only the reader's own rows are counted, and a queued row is not counted until its verdict is final
test('days count submissions and accepted per reader, in date order', async () => {
  const url = await serve()
  const cookie = await signIn(url)
  await signIn(url, 'good-bob')
  const ada = await userOf()
  const bob = await userOf('good-bob')
  await Submission.insertMany([
    row(ada._id, '2026-12-16T09:00:00Z', { verdict: 'Accepted' }),
    row(ada._id, '2026-12-16T10:00:00Z'),
    row(ada._id, '2026-12-16T11:00:00Z', { status: 'queued', verdict: undefined, pending: true }),
    row(ada._id, '2026-12-10T09:00:00Z', { verdict: 'Accepted' }),
    row(bob._id, '2026-12-16T09:00:00Z', { verdict: 'Accepted' }),
  ])
  await settle()
  const body = await (await activity(url, cookie)).json()
  assert.deepStrictEqual(body.days, [
    { date: '2026-12-10', submissions: 1, accepted: 1 },
    { date: '2026-12-16', submissions: 2, accepted: 1 },
  ])
  assert.deepStrictEqual(body.totals, { submissions: 3, activeDays: 2, maxStreak: 1, currentStreak: 0 })
})

// Intent: a day is the reader's day. The same two instants land on different dates in different zones, and `to` is the reader's today, not the server's
test('days are grouped in the requested time zone and the window ends on the reader\'s today', async () => {
  const url = await serve({ now: () => Date.parse('2026-12-18T20:00:00Z') })
  const cookie = await signIn(url)
  const ada = await userOf()
  // 17 Dec 20:00 UTC = 18 Dec 01:30 in Kolkata (+5:30) = 17 Dec 12:00 in Los Angeles (-8)
  // 18 Dec 03:00 UTC = 18 Dec 08:30 in Kolkata        = 17 Dec 19:00 in Los Angeles
  await seed(ada._id, ['2026-12-17T20:00:00Z', '2026-12-18T03:00:00Z'])
  const dates = async (tz) => {
    const body = await (await activity(url, cookie, `?tz=${encodeURIComponent(tz)}`)).json()
    return { to: body.to, days: body.days.map((d) => `${d.date}:${d.submissions}`) }
  }
  assert.deepStrictEqual(await dates('UTC'), { to: '2026-12-18', days: ['2026-12-17:1', '2026-12-18:1'] })
  assert.deepStrictEqual(await dates('Asia/Kolkata'), { to: '2026-12-19', days: ['2026-12-18:2'] })
  assert.deepStrictEqual(await dates('America/Los_Angeles'), { to: '2026-12-18', days: ['2026-12-17:2'] })
  // no tz at all is UTC, the documented default
  const plain = await (await activity(url, cookie)).json()
  assert.deepStrictEqual(plain.days.map((d) => d.date), ['2026-12-17', '2026-12-18'])
})

// Intent: daylight saving makes a 25-hour day; a submission an hour before midnight on either side of the change must still land on the right date
test('a daylight-saving change does not move a submission to the wrong day', async () => {
  const url = await serve({ now: () => Date.parse('2026-11-03T12:00:00Z') })
  const cookie = await signIn(url)
  const ada = await userOf()
  // New York leaves daylight time on 1 Nov 2026 at 02:00 local (06:00 UTC)
  await seed(ada._id, [
    '2026-11-01T03:59:00Z', // 31 Oct 23:59 EDT (-4)
    '2026-11-01T04:00:00Z', // 1 Nov 00:00 EDT
    '2026-11-02T04:59:00Z', // 1 Nov 23:59 EST (-5), 24 h 59 min after the one above
    '2026-11-02T05:00:00Z', // 2 Nov 00:00 EST
  ])
  const body = await (await activity(url, cookie, '?tz=America/New_York')).json()
  assert.deepStrictEqual(body.days.map((d) => `${d.date}:${d.submissions}`), ['2026-10-31:1', '2026-11-01:2', '2026-11-02:1'])
})

// Intent: the streaks the header shows: the longest run, and the run that is still alive (it may end yesterday, because today is not over)
test('streaks: longest run, and a current run that may end yesterday', async () => {
  const url = await serve()
  const cookie = await signIn(url)
  const ada = await userOf()
  // a run of 4 (1-4 Dec), a gap, then 16, 17 Dec: today is the 18th, so the current run is 2 and still alive
  await seed(ada._id, ['2026-12-01', '2026-12-02', '2026-12-03', '2026-12-04', '2026-12-16', '2026-12-17'].map((d) => `${d}T12:00:00Z`))
  const alive = (await (await activity(url, cookie)).json()).totals
  assert.deepStrictEqual([alive.maxStreak, alive.currentStreak, alive.activeDays], [4, 2, 6])
  // a day today extends it
  await seed(ada._id, ['2026-12-18T01:00:00Z'])
  assert.strictEqual((await (await activity(url, cookie)).json()).totals.currentStreak, 3)
})

// Intent: two empty days end the current run (only today may be empty) while the longest one is kept
test('a run that ended two days ago is not current', async () => {
  const url = await serve()
  const cookie = await signIn(url)
  await seed((await userOf())._id, ['2026-12-14', '2026-12-15', '2026-12-16'].map((d) => `${d}T12:00:00Z`))
  const { totals } = await (await activity(url, cookie)).json()
  assert.deepStrictEqual([totals.maxStreak, totals.currentStreak], [3, 0])
})

// Intent: the year selector: a past year is its whole calendar year with no current streak, the current year runs up to today, and rows of other years are left out
test('year selects a calendar year', async () => {
  const url = await serve()
  const cookie = await signIn(url)
  await seed((await userOf())._id, ['2025-12-31T23:00:00Z', '2025-12-30T23:00:00Z', '2026-01-01T00:30:00Z', '2026-06-01T10:00:00Z'])
  const past = await (await activity(url, cookie, '?year=2025')).json()
  assert.deepStrictEqual([past.from, past.to], ['2025-01-01', '2025-12-31'])
  assert.deepStrictEqual(past.days.map((d) => d.date), ['2025-12-30', '2025-12-31'])
  assert.deepStrictEqual(past.totals, { submissions: 2, activeDays: 2, maxStreak: 2, currentStreak: 0 })
  const now = await (await activity(url, cookie, '?year=2026')).json()
  assert.deepStrictEqual([now.from, now.to], ['2026-01-01', '2026-12-18'])
  assert.deepStrictEqual(now.days.map((d) => d.date), ['2026-01-01', '2026-06-01'])
  // the boundary follows the zone: in Los Angeles that 00:30 UTC row on 1 Jan is still 31 Dec 2025
  const la = await (await activity(url, cookie, '?year=2026&tz=America/Los_Angeles')).json()
  assert.deepStrictEqual(la.days.map((d) => d.date), ['2026-06-01'])
})

// Intent: bad input is the caller's 400 with a message, never a 500 from the database or an empty answer that hides the mistake
test('a bad year or time zone is 400', async () => {
  const url = await serve()
  const cookie = await signIn(url)
  for (const query of ['?year=abcd', '?year=26', '?year=2019', '?year=2027', '?year=2026-01', '?year=2026&year=2025', '?tz=', '?tz=Mars/Phobos', '?tz=%2B05:30', '?tz=Asia/Kolkata/../x', `?tz=${'a'.repeat(65)}`, '?tz=UTC&tz=UTC']) {
    const res = await activity(url, cookie, query)
    assert.strictEqual(res.status, 400, query)
    assert.ok((await res.json()).error, query)
  }
})

// Intent: the cost claim. Counting is ONE aggregation over the reader's counters, answered through the (userId, slot) index, and it never touches the submission rows
// (which hold up to 640 KB each), whatever the number of days
test('activity is one query over the counters, by index, and never reads submission rows', async () => {
  const url = await serve()
  const cookie = await signIn(url)
  const ada = await userOf()
  await seed(ada._id, Array.from({ length: 30 }, (_, i) => `2026-11-${String(i + 1).padStart(2, '0')}T10:00:00Z`))
  const ops = []
  mongoose.set('debug', (collection, method) => ops.push(`${collection}.${method}`))
  try {
    assert.strictEqual((await activity(url, cookie)).status, 200)
  } finally {
    mongoose.set('debug', false)
  }
  assert.deepStrictEqual(ops.filter((o) => o.startsWith('submissions.')), [])
  assert.deepStrictEqual(ops.filter((o) => o.startsWith('useractivities.')), ['useractivities.aggregate'])

  const plan = await UserActivity.aggregate([{ $match: { userId: ada._id, slot: { $gte: new Date('2025-12-18'), $lt: new Date('2026-12-20') } } }, { $group: { _id: null, n: { $sum: '$submissions' } } }]).explain()
  // winningPlan only: explain also lists the plans the planner rejected
  assert.match(JSON.stringify(plan.queryPlanner.winningPlan.queryPlan), /"indexName":"userId_1_slot_1"/)
})

// Intent: the point of the counters. A heavy reader's rows are trimmed to 50 per problem, but the map and the rate must still count every submission they made
test('the map and the rate count submissions whose rows were trimmed away', async () => {
  const url = await serve()
  const cookie = await signIn(url)
  const ada = await userOf()
  // 120 finished submissions on one day, 30 of them Accepted, as live counters would hold them; only 50 rows are left in the history
  await UserActivity.create({ userId: ada._id, slot: new Date('2026-12-17T10:00:00Z'), submissions: 120, accepted: 30, unjudged: 0 })
  await Submission.insertMany(Array.from({ length: 50 }, (_, i) => row(ada._id, `2026-12-17T10:${String(i).padStart(2, '0')}:00Z`)))
  const body = await (await activity(url, cookie)).json()
  assert.deepStrictEqual(body.days, [{ date: '2026-12-17', submissions: 120, accepted: 30 }])
  assert.deepStrictEqual((await stats(url, cookie)).acceptance, { accepted: 30, submissions: 120, rate: 0.25 })
})

// Intent: half-hour and 45-minute zones must sum exactly: the slots are 15 minutes, so a day boundary in Kolkata (+5:30) or Kathmandu (+5:45) never splits a slot
test('slots sum exactly into zones with a 30 or 45 minute offset', async () => {
  const url = await serve({ now: () => Date.parse('2026-12-18T12:00:00Z') })
  const cookie = await signIn(url)
  const ada = await userOf()
  // Kolkata midnight of 17 Dec is 16 Dec 18:30 UTC; Kathmandu's is 16 Dec 18:15 UTC
  await seed(ada._id, ['2026-12-16T18:29:00Z', '2026-12-16T18:30:00Z', '2026-12-16T18:14:59Z', '2026-12-16T18:15:00Z'])
  const days = async (tz) => (await (await activity(url, cookie, `?tz=${tz}`)).json()).days.map((d) => `${d.date}:${d.submissions}`)
  assert.deepStrictEqual(await days('Asia/Kolkata'), ['2026-12-16:3', '2026-12-17:1'])
  // 18:14:59 and 18:15:00 are in different slots, so the Kathmandu cut (18:15) is exact
  assert.deepStrictEqual(await days('Asia/Kathmandu'), ['2026-12-16:1', '2026-12-17:3'])
})

// ---- the pure date rules ----

// Intent: the helpers behind the route, with plain values, so the edge cases (year ends, leap day, zone names) are cheap to pin
test('date helpers: zone names, windows and streaks', () => {
  assert.strictEqual(parseTimeZone(undefined), 'UTC')
  for (const ok of ['UTC', 'Asia/Kolkata', 'America/Argentina/Buenos_Aires', 'Etc/GMT+5']) assert.strictEqual(parseTimeZone(ok), ok)
  for (const bad of ['', 'Nowhere/City', '+05:30', 'Asia//Kolkata', 7, ['UTC'], 'UTC; drop']) assert.strictEqual(parseTimeZone(bad), null, String(bad))

  assert.strictEqual(addDays('2028-03-01', -1), '2028-02-29')
  assert.strictEqual(addDays('2026-01-01', -1), '2025-12-31')
  assert.deepStrictEqual(windowFor({ today: '2026-12-18' }), { from: '2025-12-19', to: '2026-12-18' })
  // a leap year is 366 days but the default window is still 365 cells (53 columns hold either)
  assert.deepStrictEqual(windowFor({ today: '2028-12-31' }), { from: '2028-01-02', to: '2028-12-31' })
  assert.deepStrictEqual(windowFor({ year: '2026', today: '2026-12-18' }), { from: '2026-01-01', to: '2026-12-18' })
  assert.deepStrictEqual(windowFor({ year: '2024', today: '2026-12-18' }), { from: '2024-01-01', to: '2024-12-31' })
  assert.strictEqual(windowFor({ year: '2027', today: '2026-12-18' }), null)

  const t = { to: '2026-12-18', today: '2026-12-18' }
  assert.deepStrictEqual(streaks([], t), { maxStreak: 0, currentStreak: 0 })
  // runs across a month and a year end are consecutive
  assert.deepStrictEqual(streaks(['2025-12-30', '2025-12-31', '2026-01-01'], { to: '2026-01-01', today: '2026-01-01' }), { maxStreak: 3, currentStreak: 3 })
  assert.deepStrictEqual(streaks(['2026-12-17'], t), { maxStreak: 1, currentStreak: 1 })
  assert.deepStrictEqual(streaks(['2026-12-16'], t), { maxStreak: 1, currentStreak: 0 })
  // a window that ended before today has no current streak even if it ends on an active day
  assert.deepStrictEqual(streaks(['2025-12-30', '2025-12-31'], { to: '2025-12-31', today: '2026-12-18' }), { maxStreak: 2, currentStreak: 0 })
})

// ---- GET /me/profile-stats ----

// Intent: a new reader sees zeros against the real totals and an acceptance of null (not 0 %), plus the card's name and join date
test('profile-stats for a new reader is zeros against the totals', async () => {
  const url = await serve()
  const cookie = await signIn(url, 'good-ada')
  const ada = await userOf('good-ada')
  const body = await stats(url, cookie)
  const total = problemStore.list.length
  assert.deepStrictEqual(body.solved.all, { solved: 0, total })
  assert.strictEqual(body.solved.easy.total + body.solved.medium.total + body.solved.hard.total, total)
  assert.deepStrictEqual(body.acceptance, { accepted: 0, submissions: 0, rate: null })
  assert.deepStrictEqual([body.attempting, body.recent], [0, []])
  assert.deepStrictEqual(body.user, { name: 'good-ada', picture: null, joinedAt: ada.createdAt.toISOString() })
})

// Intent: solved is an Accepted submission or the reader's own solved tick, counted once per problem, by difficulty; attempting is worked on but not solved
test('solved counts Accepted and solved ticks once per problem, by difficulty', async () => {
  const url = await serve()
  const cookie = await signIn(url)
  const ada = await userOf()
  // two Accepted rows on the easy problem count once; the medium one is only ticked solved; a removed problem's tick counts for nothing
  await Submission.insertMany([row(ada._id, '2026-12-01T10:00:00Z', { verdict: 'Accepted' }), row(ada._id, '2026-12-02T10:00:00Z', { verdict: 'Accepted' })])
  await Progress.insertMany([
    { userId: ada._id, kind: 'problem', slug: MEDIUM, status: 'solved', at: new Date() },
    { userId: ada._id, kind: 'problem', slug: 'long-gone', status: 'solved', at: new Date() },
    { userId: ada._id, kind: 'article', slug: 'caching', status: 'read', at: new Date() },
  ])
  const body = await stats(url, cookie)
  const dif = (slug) => problemStore.bySlug.get(slug).difficulty
  assert.strictEqual(body.solved.all.solved, 2)
  assert.strictEqual(body.solved[dif(EASY)].solved, 1)
  assert.strictEqual(body.solved[dif(MEDIUM)].solved, 1)
  assert.strictEqual(body.attempting, 0)
})

// Intent: "Attempting" is any problem the reader worked on and has not solved, whether they ticked it or only submitted; solving it removes it from the count
test('attempting counts ticked-attempted and submitted-but-unsolved problems', async () => {
  const url = await serve()
  const cookie = await signIn(url)
  const ada = await userOf()
  await Submission.insertMany([row(ada._id, '2026-12-01T10:00:00Z'), row(ada._id, '2026-12-02T10:00:00Z', { problem: MEDIUM })])
  assert.strictEqual((await stats(url, cookie)).attempting, 2)
  await Progress.create({ userId: ada._id, kind: 'problem', slug: EASY, status: 'attempted', at: new Date() })
  assert.strictEqual((await stats(url, cookie)).attempting, 2, 'a tick and a submission on one problem are still one problem')
  await Submission.create(row(ada._id, '2026-12-03T10:00:00Z', { verdict: 'Accepted' }))
  assert.strictEqual((await stats(url, cookie)).attempting, 1)
})

// Intent: the acceptance rate is accepted over the reader's finished submissions; the judge's own failures, queued rows and other readers' rows are not in it
test('acceptance rate leaves out judge failures, unfinished rows and other readers', async () => {
  const url = await serve()
  const cookie = await signIn(url)
  await signIn(url, 'good-bob')
  const ada = await userOf()
  const bob = await userOf('good-bob')
  await Submission.insertMany([
    row(ada._id, '2026-12-01T10:00:00Z', { verdict: 'Accepted' }),
    row(ada._id, '2026-12-01T11:00:00Z', { verdict: 'Wrong Answer' }),
    row(ada._id, '2026-12-01T12:00:00Z', { verdict: 'Runtime Error' }),
    row(ada._id, '2026-12-01T13:00:00Z', { verdict: 'Judge Error' }),
    row(ada._id, '2026-12-01T14:00:00Z', { verdict: 'Judge Timeout' }),
    row(ada._id, '2026-12-01T15:00:00Z', { status: 'queued', verdict: undefined, pending: true }),
    row(bob._id, '2026-12-01T10:00:00Z', { verdict: 'Accepted' }),
    row(bob._id, '2026-12-01T10:30:00Z', { verdict: 'Accepted' }),
  ])
  await settle()
  assert.deepStrictEqual((await stats(url, cookie)).acceptance, { accepted: 1, submissions: 3, rate: 0.333 })
})

// Intent: the recent list is the ten newest Accepted submissions with the problem's title and slug to link to, newest first, and nothing of the code
test('recent is the ten newest accepted, with problem title and slug', async () => {
  const url = await serve()
  const cookie = await signIn(url)
  const ada = await userOf()
  const days = Array.from({ length: 12 }, (_, i) => `2026-12-${String(i + 1).padStart(2, '0')}T10:00:00Z`)
  await seed(ada._id, days, { verdict: 'Accepted' })
  await seed(ada._id, ['2026-12-15T10:00:00Z'], { verdict: 'Wrong Answer' })
  // a removed problem's row is not shown (no title to link to)
  await seed(ada._id, ['2026-12-16T10:00:00Z'], { verdict: 'Accepted', problem: 'long-gone' })
  const { recent } = await stats(url, cookie)
  assert.strictEqual(recent.length, 9, 'ten newest were read, one of them is a removed problem')
  assert.strictEqual(recent[0].at, '2026-12-12T10:00:01.000Z')
  assert.deepStrictEqual(Object.keys(recent[0]), ['id', 'at', 'problem'])
  assert.deepStrictEqual(recent[0].problem, { slug: EASY, number: problemStore.bySlug.get(EASY).number, title: problemStore.bySlug.get(EASY).title, difficulty: problemStore.bySlug.get(EASY).difficulty })
  const times = recent.map((r) => Date.parse(r.at))
  assert.deepStrictEqual([...times].sort((a, b) => b - a), times)
})

// Intent: the cost claim: the page's whole summary is at most four reads (ticks, one grouped count, the ten newest, the counter totals), however many submissions the reader has
test('profile-stats makes at most four database reads', async () => {
  const url = await serve()
  const cookie = await signIn(url)
  await seed((await userOf())._id, Array.from({ length: 40 }, (_, i) => `2026-12-${String((i % 28) + 1).padStart(2, '0')}T10:00:00Z`), { verdict: 'Accepted' })
  const ops = []
  mongoose.set('debug', (collection, method) => ops.push(`${collection}.${method}`))
  try {
    assert.strictEqual((await call(url, 'GET', '/profile-stats', { cookie })).status, 200)
  } finally {
    mongoose.set('debug', false)
  }
  assert.deepStrictEqual(ops.filter((o) => o.startsWith('submissions.') || o.startsWith('progresses.') || o.startsWith('useractivities.')).sort(), ['progresses.find', 'submissions.aggregate', 'submissions.find', 'useractivities.aggregate'])
})
