#!/usr/bin/env node
// Records what DynamoDB Local answers to the cases of test/twins/dynamodb.
// Usage: DYNAMODB_ENDPOINT=http://127.0.0.1:<port> TWIN_PYTHON=<python with boto3> node scripts/twin-record-dynamodb.js
// Start it first: docker run -d -p 127.0.0.1:<port>:8000 amazon/dynamodb-local -jar DynamoDBLocal.jar -inMemory -sharedDb
// Why a local endpoint only, with made-up keys: a recording must never touch a cloud account.
const fs = require('node:fs')
const { execFileSync } = require('node:child_process')
const { caseFiles, recordedPath } = require('../test/twins/pyCases')
const { program } = require('../test/twins/dynamodb/run')

const ENDPOINT = process.env.DYNAMODB_ENDPOINT || ''
if (!/^http:\/\/(127\.0\.0\.1|localhost):\d+$/.test(ENDPOINT)) throw new Error('set DYNAMODB_ENDPOINT to a local DynamoDB Local')

// Why the tables are made from the same settings as our part's file: both sides then hold the same keys and indexes.
const REAL = (tables) => `import json, boto3 as _boto3
from decimal import Decimal
from boto3.dynamodb.conditions import Key, Attr

_at = {"endpoint_url": ${JSON.stringify(ENDPOINT)}, "region_name": "us-east-1", "aws_access_key_id": "test", "aws_secret_access_key": "test"}

class boto3:
    client = staticmethod(lambda name, **kw: _boto3.client(name, **_at))
    resource = staticmethod(lambda name, **kw: _boto3.resource(name, **_at))

kv = boto3.resource("dynamodb").Table

def make_tables():
    db = boto3.client("dynamodb")
    for name in db.list_tables()["TableNames"]:
        db.delete_table(TableName=name)
    for name, spec in json.loads(${JSON.stringify(JSON.stringify(tables))}).items():
        kinds = {}
        def schema(source):
            out = []
            for field, kind in (("partition_key", "HASH"), ("sort_key", "RANGE")):
                if field in source:
                    kinds[source[field]["name"]] = source[field]["type"]
                    out.append({"AttributeName": source[field]["name"], "KeyType": kind})
            return out
        more = {}
        keys = schema(spec)
        if spec.get("indexes"):
            more["GlobalSecondaryIndexes"] = [{"IndexName": i["name"], "KeySchema": schema(i), "Projection": {"ProjectionType": "ALL"}} for i in spec["indexes"]]
        if spec.get("stream"):
            more["StreamSpecification"] = {"StreamEnabled": True, "StreamViewType": spec["stream"]}
        db.create_table(TableName=name, KeySchema=keys, AttributeDefinitions=[{"AttributeName": n, "AttributeType": t} for n, t in kinds.items()],
                        BillingMode="PAY_PER_REQUEST", **more)

make_tables()`

for (const file of caseFiles('dynamodb')) {
  const cases = {}
  for (const c of JSON.parse(fs.readFileSync(file, 'utf8'))) {
    const code = `${program(c, REAL(c.tables))}\nprint(json.dumps(handle()))\n`
    cases[c.name] = JSON.parse(execFileSync(process.env.TWIN_PYTHON || 'python3', ['-'], { input: code, encoding: 'utf8', maxBuffer: 1 << 26 }))
  }
  // Why one case per line: a changed answer then shows as one changed line in review
  const body = Object.entries(cases).map(([name, r]) => `  ${JSON.stringify(name)}: ${JSON.stringify(r)}`).join(',\n')
  fs.writeFileSync(recordedPath(file), `{"recorded_with": "DynamoDB Local (amazon/dynamodb-local) with boto3", "cases": {\n${body}\n}}\n`)
  console.log(file, Object.keys(cases).length)
}
