// tests: Kafka twin (42-COMPONENT-ALGORITHMS.md section C): test/twins/kafka on our event-stream part, compared with
// what one Kafka broker (KRaft) answered (scripts/twin-record-kafka.js). No real product is needed here.
const path = require('node:path')
const { twinTests } = require('./twins/pyCases')
const { compare } = require('./twins/kafka/run')

twinTests('kafka', compare, path.join(__dirname, 'twins/differences.kafka.yaml'))
