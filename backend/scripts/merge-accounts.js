// script: `node scripts/merge-accounts.js [--write | --check]` (from backend/) merges the accounts of MERGE_SOURCES into MERGE_TARGET. A dry run (counts only,
// no writes) unless --write; --check re-derives and reports what is missing. Uses MONGODB_URI; prints counts only, never connection details or people.
require('dotenv').config()
const mongoose = require('mongoose')
const { run, parseSources, ConfigError } = require('../services/accountMerge/run')

// WHY thin: every rule lives in the service, where it is tested
const main = async () => {
  const args = process.argv.slice(2)
  // WHY refused: a mistyped flag must not look like a run that did what was asked
  if (args.some((a) => a !== '--write' && a !== '--check') || args.length > 1) throw new ConfigError('use at most one of --write or --check')
  const { MONGODB_URI, MERGE_SOURCES, MERGE_TARGET } = process.env
  if (!MONGODB_URI) throw new ConfigError('Missing required environment variable: MONGODB_URI')
  // WHY checked before connecting: a wrong setup should fail without touching the database
  parseSources(MERGE_SOURCES, MERGE_TARGET)
  // WHY automatic indexing and collection creation off: they would write to the target during a dry run
  await mongoose.connect(MONGODB_URI, { dbName: MERGE_TARGET, autoIndex: false, autoCreate: false })
  const write = args[0] === '--write'
  const check = args[0] === '--check'
  const counts = await run({ sources: MERGE_SOURCES, write, check })
  console.log(`${check ? 'Check' : write ? 'Merge' : 'Dry run (nothing written)'}: ${JSON.stringify(counts)}`)
  // WHY a failing exit code: a script or workflow must notice missing rows
  if (check && Object.keys(counts.missing).length) process.exitCode = 1
  await mongoose.disconnect()
}

main().catch(async (err) => {
  // WHY name and code only: driver messages quote key values, which can be a person's Google subject
  console.error(`Merge failed: ${err instanceof ConfigError ? err.message : `${err && err.name} ${(err && err.code) || ''}`}`)
  process.exitCode = 1
  await mongoose.disconnect()
})
