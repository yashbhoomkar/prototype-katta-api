// service: one-time startup migration of workspace rows saved before the canvas/answer split
const Workspace = require('../models/Workspace')

// WHY one aggregation-pipeline update: it rewrites every old row in a single batched write on the server, never a find-then-save loop per row
// old rows look like { answer: <string>, design, version, updatedAt }; they become the two-half shape the code now reads
// the old `design` is dropped on purpose: it was an opaque, client-defined format that canvas format 1 cannot read, so keeping it would only
// leave dead bytes in every row; the written answer, its version and its time are kept, so the reader's answer and its history survive the change of shape
// all expressions in one $set read the row as it was before the stage, so `$answer` and `$version` below are still the old values
// answer.updatedAt takes the row's old updatedAt (the row-level updatedAt stays as it is); a non-string answer cannot occur but would not crash the stage
const PIPELINE = [
  {
    $set: {
      answer: {
        text: { $cond: [{ $eq: [{ $type: '$answer' }, 'string'] }, '$answer', ''] },
        version: { $ifNull: ['$version', 0] },
        updatedAt: { $ifNull: ['$updatedAt', null] },
      },
      canvas: { doc: null, version: 0, updatedAt: null },
    },
  },
  { $unset: ['design', 'version'] },
]

// idempotent: the filter matches only rows with no canvas half, so a row that is already migrated (or created in the new shape) is skipped,
// and a second run, or a second server starting at the same time, changes nothing; returns how many rows it changed so the caller logs only a count
// updatePipeline is Mongoose's explicit opt-in for pipeline updates (it refuses an array otherwise, to stop an accidental one)
// (the filter reads every row once at startup; the table is one row per reader per problem, so this is a short scan, not a per-request cost)
const migrateOldWorkspaces = async () => {
  const result = await Workspace.updateMany({ canvas: { $exists: false } }, PIPELINE, { updatePipeline: true })
  return result.modifiedCount
}

module.exports = { migrateOldWorkspaces }
