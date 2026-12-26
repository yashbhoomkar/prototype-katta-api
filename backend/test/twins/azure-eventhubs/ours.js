// Azure Event Hubs twin: our clients against what the emulator answered.
const fs = require('node:fs')
const path = require('node:path')
const { cloudCompare } = require('../cloud')

// Why the common names after each side's own: they are used only when a case runs
const extra = fs.readFileSync(path.join(__dirname, 'common.py'), 'utf8')
function parts(c) {
  const { streamPart, blobPart } = require('../../judge2LldKit')
  return [streamPart('bus', 'topics:\n  hub: {}\n', c.partitions || 2), blobPart('media', 'buckets:\n  checkpoints: {}\n')]
}
module.exports = { compare: cloudCompare('azure-eventhubs', parts, extra) }
