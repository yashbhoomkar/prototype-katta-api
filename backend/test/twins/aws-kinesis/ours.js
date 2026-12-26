// AWS Kinesis twin: our boto3 client against what kinesalite answered.
const fs = require('node:fs')
const path = require('node:path')
const { cloudCompare } = require('../cloud')

const shared = fs.readFileSync(path.join(__dirname, 'common.py'), 'utf8')
const parts = (c) => [{ ...require('../../judge2LldKit').streamPart('bus', 'topics:\n  clicks: {}\n', c.shards || 1), component: 'aws.kinesis-data-streams' }]
module.exports = { compare: cloudCompare('aws-kinesis', parts, shared) }
