'use strict'
// H-G04. Why this rule exists: a message that nobody reads is a message that is never handled. Every queue, topic or stream on
// the canvas needs some part that runs code to read it, or the work put into it silently piles up.
const { QUEUE_ROLES, hasReader } = require('./graph')

module.exports = {
  id: 'H-G04',
  title: 'Queues have readers',
  why: 'What is put in a queue, topic or stream is handled only if something that runs code reads it.',
  severity: 'error',
  check(design) {
    return design.parts
      .filter((p) => QUEUE_ROLES.has(p.role) && !hasReader(design, p))
      .map((p) => ({ code: 'queue_unread', part: p.id, message: `Nothing that runs code reads ${p.name}, so what is put there is never handled.` }))
  },
}
