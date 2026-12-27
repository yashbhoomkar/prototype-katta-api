// File storage twin: our shared file system against a real POSIX one, step for step.
const { cloudCompare } = require('../cloud')
const fs = require('node:fs')
const path = require('node:path')

const common = fs.readFileSync(path.join(__dirname, 'common.py'), 'utf8')

module.exports = { compare: cloudCompare('file-storage', () => [require('../../judge2LldKit').filesPart('share')], common) }
