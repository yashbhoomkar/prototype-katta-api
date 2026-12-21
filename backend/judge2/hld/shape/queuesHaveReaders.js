'use strict'
// H-G04. Why this rule exists: a message that nobody reads is a message that is never handled. Every queue, topic or stream on
// the canvas needs a worker or a function reading it, or the work put into it silently piles up.
const { QUEUE_ROLES, hasReader } = require('./graph')

module.exports = {
  id: 'H-G04',
  title: 'Queues have readers',
  why: 'A queue, topic or stream that no worker or function reads never gets its messages handled.',
  severity: 'error',
  check(design) {
    return design.parts
      .filter((p) => QUEUE_ROLES.has(p.role) && !hasReader(design, p))
      .map((p) => ({ code: 'queue_unread', part: p.id, message: `${p.name} (${p.id}) has no worker or function reading it.` }))
  },
}
