// Azure Service Bus twin: our clients against what the emulator answered.
const { cloudCompare } = require('../cloud')

// Why the emulator's numbers: a 5 s lock and three deliveries, as real.py declares them
const SET = 'visibility_timeout_seconds: 5, max_delivery_count: 3'
function parts(c) {
  const { queuePart } = require('../../judge2LldKit')
  if (c.kind === 'topic') {
    return [queuePart('bus', `topics:\n  jobs:\n    subscriptions:\n      billing: {${SET}}\n      audit: {${SET}, filter: {kind: paid}}\n`)]
  }
  const more = c.kind === 'sessions' ? ', sessions: true' : c.kind === 'dedup' ? ', duplicate_detection_seconds: 20' : ''
  return [queuePart('bus', `queues:\n  jobs: {${SET}${more}}\n`)]
}
module.exports = { compare: cloudCompare('azure-servicebus', parts) }
