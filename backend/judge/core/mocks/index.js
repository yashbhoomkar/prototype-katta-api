'use strict'
// Why this file exists: the judge file names a mock by id ("externals[].mock", JUDGE.md 8.1) and the harness must
// find reviewed code for it; an unknown id fails loudly instead of silently mocking nothing.
const { ScriptedMock } = require('./scripted')

const FACTORIES = {
  payments: require('./payments'),
  push: require('./push'),
  // an "anything goes" mock for tests of the harness itself: every function named in `functions` echoes its arguments
  echo: (name, functions = ['echo']) => new ScriptedMock(name, { functions: Object.fromEntries(functions.map((f) => [f, (args) => ({ ok: true, args })])) })
}

const createMock = (id, name) => {
  const make = FACTORIES[id]
  if (!make) throw new Error(`no mock called ${JSON.stringify(id)} (known: ${Object.keys(FACTORIES).join(', ')})`)
  return make(name)
}

module.exports = { createMock, MOCK_IDS: Object.keys(FACTORIES) }
