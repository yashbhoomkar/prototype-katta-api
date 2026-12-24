// Fault `client`: what a user's app or phone does in a test: it connects to the realtime gateway, leaves, reads what was
// pushed, or (for push, email and SMS) reads what arrived or stops being reachable.
// Why a fault step: it is a world action on parts whose names the test cannot know, exactly like the other faults.
// Why only applyToWorld: it is a problem test's step; the engine's design re-test sends no client steps.
'use strict'

// Which kind of part each step speaks to
const KIND = Object.freeze({ connect: 'realtime-gateway', disconnect: 'realtime-gateway', received: 'realtime-gateway', delivered: 'notification', unreachable: 'notification' })

module.exports = {
  id: 'client',
  KIND,
  applyToWorld: (world, params) => world.parts.filter((p) => p.kind === KIND[params.do]).map((p) => ({ part: p.name, action: params.do, args: params.args })),
}
