'use strict'
// Why this file exists: notification problems send push messages through an outside service; this is its mock,
// so tests can count how many were sent and make one fail.
const { ScriptedMock } = require('./scripted')

module.exports = (name) =>
  new ScriptedMock(name, {
    functions: {
      send: () => ({ ok: true })
    },
    behaviours: {
      timeout: () => ({ error: 'timeout', message: 'push timed out' }),
      fail: () => ({ result: { ok: false, reason: 'unreachable' } })
    }
  })
