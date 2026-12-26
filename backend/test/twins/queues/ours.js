// Runs the queue twin cases on our queue and topic simulators and compares each step with the recording (record.py).
const fs = require('node:fs')
const path = require('node:path')
const { isDeepStrictEqual } = require('node:util')
const { runWorld, queuePart, topicPart } = require('../../judge2LldKit')

// Why the same verbs as record.py's on RabbitMQ: a worker that dies is a visibility timeout that runs out
const BEHAVIOUR = `held, counts = {}, {}
events = topic("events")

def put(body, queue_name="jobs"):
    queue(queue_name).send_message(MessageBody=body)

def publish(body, kind):
    events.publish(Message=body, MessageAttributes={"kind": {"DataType": "String", "StringValue": kind}})
    time.sleep(1)

def take(queue_name="jobs"):
    reply = queue(queue_name).receive_message(AttributeNames=["ApproximateReceiveCount"])
    if "Messages" not in reply:
        return None
    m = reply["Messages"][0]
    held[m["Body"]] = (queue_name, m["ReceiptHandle"])
    counts[m["Body"]] = int(m["Attributes"]["ApproximateReceiveCount"])
    return m["Body"]

def ack(body):
    queue_name, handle = held.pop(body)
    queue(queue_name).delete_message(ReceiptHandle=handle)

def crash(body):
    held.pop(body)
    time.sleep(31)

def redelivered(body):
    return counts[body] > 1
`
const indent = (text, by) => text.split('\n').map((l) => by + l).join('\n')

// Why one try per step: a real client carries on after an error, so the later steps must run.
function program(c) {
  const lines = ['def handle():', '    out = []']
  if (!c.topics) for (const name of Object.keys(c.queues)) lines.push(`    ${name} = queue("${name}")`)
  for (const step of c.steps) {
    if (step.wait) {
      lines.push(`    time.sleep(${step.wait / 1000})`)
      continue
    }
    const body = step.do ? [indent(step.do, '        '), '        out.append("ok")'] : [`        out.append(plain(${step}))`]
    lines.push('    try:', ...body, '    except Exception as e:', '        out.append(failure(e))')
  }
  const head = `from katta import queue${c.topics ? ', topic' : ''}\nimport time\n`
  return `${head}\n${fs.readFileSync(path.join(__dirname, 'plain.py'), 'utf8')}\n${c.topics ? BEHAVIOUR : ''}\n${lines.join('\n')}\n    return out\n`
}

// Why JSON as the file: JSON is valid YAML, so the case's settings are the queue file as they are
function parts(c) {
  const out = [queuePart('q', JSON.stringify({ queues: c.queues }))]
  for (const [name, subscribers] of Object.entries(c.topics || {})) {
    const subscriptions = Object.entries(subscribers).map(([to, kind]) => ({ to, ...(kind ? { filter: { kind: [kind] } } : {}) }))
    out.push(topicPart('t', JSON.stringify({ topics: { [name]: { subscriptions } } })))
  }
  return out
}

async function ours(c) {
  const { trace, result } = await runWorld({ code: program(c), parts: parts(c) })
  // Why a value, not a throw: a case our world cannot run at all is a difference to list, not a broken test
  if (!result.ok || trace.error) return [{ error: 'WorldRefused', message: JSON.stringify(result.violations || trace.error) }]
  return trace.response
}

// One row per case: {case, steps: the numbers of the steps that differ, real, ours, recorded, expected}.
async function compare() {
  const rows = []
  for (const file of fs.readdirSync(__dirname).filter((f) => f.endsWith('.json') && !f.endsWith('.recorded.json')).sort()) {
    const cases = JSON.parse(fs.readFileSync(path.join(__dirname, file), 'utf8'))
    const recorded = JSON.parse(fs.readFileSync(path.join(__dirname, file.replace(/\.json$/, '.recorded.json')), 'utf8')).cases
    for (const c of cases) {
      const real = recorded[c.name] || []
      const got = await ours(c)
      const count = c.steps.filter((s) => !s.wait).length
      const steps = Array.from({ length: count }, (_, n) => n).filter((n) => !isDeepStrictEqual(real[n], got[n]))
      rows.push({ case: c.name, steps, real: steps.map((n) => real[n]), ours: steps.map((n) => got[n]), recorded: real.length, expected: count })
    }
  }
  return rows
}

module.exports = { compare }
