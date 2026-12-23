'use strict'
// Which parts of a canvas have a file, for the canvas validator (models/Canvas.js): a drawing saved with a `file` on a part must still be accepted.

// The file kind of a part, from its block's role (JUDGE.md 3 table); null when the part has no file.
// spec: { role, block } from the components lookup (API-DESIGN 3.3.3)
const fileKindOf = (spec) => {
  if (!spec) return null
  switch (spec.role) {
    case 'compute':
      return 'service'
    case 'store':
      return 'schema'
    case 'cache':
      return 'cache'
    case 'queue':
      return 'topic'
    case 'fanout':
      // Why not the data pipeline: the JUDGE.md 3 table lists the queue, the event stream and pub/sub as topics; a pipeline
      // moves data between stores and has no message type or delivery mode to declare, so it is a part without a file
      return spec.block === 'data-pipeline' ? null : 'topic'
    case 'source':
      // the scheduler is a source like the client; only the scheduler has a file (which function runs, how often)
      return spec.block === 'scheduler' ? 'schedule' : null
    default:
      return null
  }
}

module.exports = { fileKindOf }
