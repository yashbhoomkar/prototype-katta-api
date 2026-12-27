// Realtime twin: our gateway against what Centrifugo did. An app's side (connect, disconnect, what arrived) is a test
// action on the part; the server's side is the reader's `realtime()` client.
const path = require('node:path')
const { isDeepStrictEqual } = require('node:util')
const fs = require('node:fs')

const CODE = `from katta import realtime
r = realtime("live")

def send(id, message):
    r.send_to_connection(id, message)

def publish(group, message):
    r.send_to_group(group, message)

def user(user, message):
    r.send_to_user(user, message)

def all(message):
    r.send_to_all(message)

def join(group, id):
    r.add_connection_to_group(group, id)

def leave(group, id):
    r.remove_connection_from_group(group, id)

def exists(id):
    return r.connection_exists(id)

def close(id):
    r.close_connection(id)
`

const ACTIONS = new Set(['connect', 'disconnect', 'received'])

// Why one list of calls per case: actions and requests happen in the order of the steps, in one world
async function play(c) {
  const { runWorld, realtimePart } = require('../../judge2LldKit')
  const calls = c.steps.map(([op, ...args]) => (ACTIONS.has(op)
    ? { actions: [{ part: 'live', action: op, args: { id: args[0], ...(args[1] && { user: args[1] }) } }] }
    : { module: 'app', function: op, args }))
  const { result } = await runWorld({ code: CODE, parts: [realtimePart('live')], calls })
  let request = 0
  let action = 0
  return c.steps.map(([op]) => {
    if (ACTIONS.has(op)) {
      const got = result.action_results[action++].result
      return op === 'connect' ? got.connected : op === 'disconnect' ? null : got
    }
    const trace = result.traces[request++]
    return trace.error ? { error: trace.error.kind } : trace.response
  })
}

async function compare() {
  const recorded = JSON.parse(fs.readFileSync(path.join(__dirname, 'cases.recorded.json'), 'utf8')).cases
  const rows = []
  for (const c of JSON.parse(fs.readFileSync(path.join(__dirname, 'cases.json'), 'utf8'))) {
    const real = recorded[c.name] || []
    const ours = await play(c)
    const steps = c.steps.map((_, n) => n).filter((n) => !isDeepStrictEqual(real[n], ours[n]))
    rows.push({ case: c.name, steps, real: steps.map((n) => real[n]), ours: steps.map((n) => ours[n]), recorded: real.length, expected: c.steps.length })
  }
  return rows
}

module.exports = { compare }
