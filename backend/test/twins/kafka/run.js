// The Kafka twin's program: one Python text for the real kafka-python 2.0 (recorder) and for our simulator (test).
const fs = require('node:fs')
const path = require('node:path')
const { stepsProgram, compareWith, indent } = require('../pyCases')

const HELPERS = fs.readFileSync(path.join(__dirname, 'helpers.py'), 'utf8')

// The body of the case: `setup` gives stream, time, TopicPartition and OffsetAndMetadata.
const program = (c, setup) => `${setup}

TOPIC = "events"

${HELPERS}

def handle():
    out = []
    s = stream(TOPIC)
${indent(stepsProgram(c.steps), 4)}
    return out
`

const OURS = `import time
from katta import stream, TopicPartition, OffsetAndMetadata

# Why polled in turns: a rebalance finishes when every member has polled again
def settle(*consumers):
    for _ in range(5):
        for c in consumers:
            c.poll(timeout_ms=300)
    return sorted(sorted(tp.partition for tp in c.assignment()) for c in consumers)`

async function oursKafka(c) {
  const { runWorld, streamPart } = require('../../judge2LldKit')
  const part = streamPart('bus', JSON.stringify({ topics: { events: {} } }), c.partitions || 1)
  const { trace, result } = await runWorld({ code: program(c, OURS), parts: [part] })
  // Why a value, not a throw: a case our world cannot run at all is a difference to list, not a broken test
  if (!result.ok || trace.error) return c.steps.map(() => ({ error: 'WorldRefused', message: JSON.stringify(result.violations || trace.error) }))
  return trace.response
}

module.exports = { program, compare: () => compareWith('kafka', oursKafka) }
