// tests: twin tests of the queue and topic against ElasticMQ (SQS calls) and RabbitMQ (behaviour), test/twins/queues.
const { twinTests } = require('./twins/family')
const { compare } = require('./twins/queues/ours')

twinTests('queues', compare)
