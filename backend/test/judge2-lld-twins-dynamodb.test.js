// tests: DynamoDB twin (42-COMPONENT-ALGORITHMS.md section C): test/twins/dynamodb on our key-value part, compared with
// what DynamoDB Local answered (scripts/twin-record-dynamodb.js). No real product is needed here.
const path = require('node:path')
const { twinTests } = require('./twins/pyCases')
const { compare } = require('./twins/dynamodb/run')

twinTests('dynamodb', compare, path.join(__dirname, 'twins/differences.dynamodb.yaml'))
