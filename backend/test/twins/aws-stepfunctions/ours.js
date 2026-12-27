// AWS Step Functions twin: our boto3 client against what Step Functions Local answered.
const fs = require('node:fs')
const path = require('node:path')
const { cloudCompare } = require('../cloud')

const shared = fs.readFileSync(path.join(__dirname, 'common.py'), 'utf8')
// Why JSON as the part's file: it is YAML too, and it is the very definition the recorder gives Step Functions
const parts = (c) => [{ ...require('../../judge2LldKit').workflowPart('flow', JSON.stringify(c.definition)), component: 'aws.step-functions' }]
module.exports = { compare: cloudCompare('aws-stepfunctions', parts, shared) }
