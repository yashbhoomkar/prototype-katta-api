// Azure Table Storage twin: our table clients against what Azurite answered.
const { cloudCompare } = require('../cloud')

const TABLES = 'tables:\n  people:\n    partition_key: {name: PartitionKey, type: S}\n    sort_key: {name: RowKey, type: S}\n'
module.exports = { compare: cloudCompare('azure-table', () => [require('../../judge2LldKit').kvPart('store', TABLES)]) }
