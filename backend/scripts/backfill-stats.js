// script: `npm run backfill:stats` (from backend/) recomputes the submission counters from the existing submission rows; run it once at rollout, and again any time
// (it is idempotent, see services/statsBackfill.js). Uses the same MONGODB_URI and ACCOUNTS_DB as the server; prints counts only, never connection details.
require('dotenv').config()
const mongoose = require('mongoose')
const ProblemStat = require('../models/ProblemStat')
const UserActivity = require('../models/UserActivity')
const { backfillStats } = require('../services/statsBackfill')

const main = async () => {
  if (!process.env.MONGODB_URI) {
    console.error('Missing required environment variable: MONGODB_URI')
    process.exit(1)
  }
  await mongoose.connect(process.env.MONGODB_URI, { dbName: process.env.ACCOUNTS_DB || 'techkatta_v2' })
  // the unique indexes first, so a run before the first server start still upserts into a collection that cannot hold duplicates
  await Promise.all([ProblemStat.init(), UserActivity.init()])
  const { activity, problems } = await backfillStats()
  console.log(`Backfill done: ${activity} activity slots and ${problems} problems checked`)
  await mongoose.disconnect()
}

main().catch((err) => {
  console.error(`Backfill failed: ${err && err.name}`)
  process.exit(1)
})
