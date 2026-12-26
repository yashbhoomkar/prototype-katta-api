// Azure Cosmos DB twin: our cosmos client against what the emulator answered.
const { cloudCompare } = require('../cloud')

const DB = 'collections:\n  orders:\n    partition_key: /userId\n    unique_keys: [[/code]]\n'
module.exports = { compare: cloudCompare('azure-cosmos', () => [{ ...require('../../judge2LldKit').docsPart('db', DB), component: 'azure.cosmos-db' }]) }
