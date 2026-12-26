// Google Firestore twin: our client against what the emulator answered.
const fs = require('node:fs')
const path = require('node:path')
const { cloudCompare } = require('../cloud')

const shared = fs.readFileSync(path.join(__dirname, 'common.py'), 'utf8')
const parts = () => [{ ...require('../../judge2LldKit').docsPart('app_db', 'collections:\n  towns: {}\n'), component: 'gcp.firestore' }]
module.exports = { compare: cloudCompare('gcp-firestore', parts, shared) }
