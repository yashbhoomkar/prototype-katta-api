// Azure Queue Storage twin: our queue client against what Azurite answered.
const { cloudCompare } = require('../cloud')

module.exports = { compare: cloudCompare('azure-queue', () => [require('../../judge2LldKit').queuePart('bus', 'queues:\n  jobs: {}\n')]) }
