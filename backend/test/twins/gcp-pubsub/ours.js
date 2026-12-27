// Google Pub/Sub twin: our publisher and subscriber against what the emulator answered.
const fs = require('node:fs')
const path = require('node:path')
const { cloudCompare } = require('../cloud')

const shared = fs.readFileSync(path.join(__dirname, 'common.py'), 'utf8')
// Why from the case: the same subscriptions the recorder creates on the emulator
function parts(c) {
  const subs = (c.subs || [{ name: 'reader' }]).map((s) => ({ pull: s.name, lock_seconds: s.ack || 10,
    ...(s.ordering ? { message_ordering: true } : {}), ...(s.filter ? { filter: s.filter } : {}),
    ...(s.dead ? { dead_letter: { topic: 'dead' }, max_delivery_count: s.dead } : {}) }))
  const topics = { shop: { subscriptions: subs }, dead: { subscriptions: [{ pull: 'graveyard' }] } }
  return [{ ...require('../../judge2LldKit').topicPart('events', JSON.stringify({ topics })), component: 'gcp.pubsub' }]
}
module.exports = { compare: cloudCompare('gcp-pubsub', parts, shared) }
