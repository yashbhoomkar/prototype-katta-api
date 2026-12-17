'use strict'
// Why this file exists: the first problems take card payments through an outside service; this is the problem's
// mock of it (JUDGE.md 8.1: mocks are reviewed code in core/mocks, not content).
const { ScriptedMock } = require('./scripted')

module.exports = (name) =>
  new ScriptedMock(name, {
    functions: {
      // charge(customer_id, amount, idempotency_key) -> { ok, payment_id }: payment ids come from a counter so every run is the same
      charge: (args, state) => ({ ok: true, payment_id: `pay_${++state.counter}` }),
      refund: (args, state) => ({ ok: true, refund_id: `ref_${++state.counter}` })
    },
    behaviours: {
      // a declined card is a normal answer, not an exception, the way payment APIs report it
      decline: () => ({ result: { ok: false, reason: 'card_declined' } }),
      // a timeout is the case a design must survive without charging twice
      timeout: () => ({ error: 'timeout', message: 'payments timed out' })
    }
  })
