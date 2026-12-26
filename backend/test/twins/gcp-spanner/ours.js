// Google Spanner twin: our client against what the emulator answered.
const fs = require('node:fs')
const path = require('node:path')
const { cloudCompare } = require('../cloud')

const shared = fs.readFileSync(path.join(__dirname, 'common.py'), 'utf8')
const SCHEMA = 'CREATE TABLE links (code TEXT PRIMARY KEY, url TEXT NOT NULL, hits BIGINT);\n' +
  'CREATE TABLE visits (link TEXT NOT NULL, ts BIGINT NOT NULL, note TEXT, seen BOOLEAN, PRIMARY KEY (link, ts));'
const parts = () => [{ ...require('../../judge2LldKit').sqlPart('app_db', SCHEMA), component: 'gcp.spanner' }]
module.exports = { compare: cloudCompare('gcp-spanner', parts, shared) }
