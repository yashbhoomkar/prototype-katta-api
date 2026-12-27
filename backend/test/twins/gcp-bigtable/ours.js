// Google Bigtable twin: our client against what the emulator answered.
const fs = require('node:fs')
const path = require('node:path')
const { cloudCompare } = require('../cloud')

const shared = fs.readFileSync(path.join(__dirname, 'common.py'), 'utf8')
const CQL = "CREATE TABLE events (row_key text PRIMARY KEY, stats text, log text) WITH families = 'stats:maxversions=1,log:maxage=7d';\n"
const parts = () => [{ ...require('../../judge2LldKit').cqlPart('events_db', CQL), component: 'gcp.bigtable' }]
module.exports = { compare: cloudCompare('gcp-bigtable', parts, shared) }
