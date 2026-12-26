// The DynamoDB twin's program: one Python text for the real boto3 (recorder) and for our simulator (test).
const { stepsProgram, compareWith, indent } = require('../pyCases')

// Why these forms: Decimals, sets and bytes are what boto3 hands a reader, and JSON would lose the type. The reply's
// metadata (request ids, headers) is left out: it differs on every call.
const PLAIN = `def plain(v):
    if v is None or isinstance(v, (bool, str, int, float)):
        return v
    if isinstance(v, Decimal):
        return {"n": str(v)}
    if isinstance(v, dict):
        # Why ConsumedCapacity too: DynamoDB Local adds it to a delete that did not ask; the cases that ask read it by name
        return {k: plain(x) for k, x in v.items() if k not in ("ResponseMetadata", "ConsumedCapacity")}
    if isinstance(v, (set, frozenset)):
        return {"set": sorted([plain(x) for x in v], key=str)}
    if isinstance(v, (list, tuple)):
        return [plain(x) for x in v]
    if isinstance(v, bytes):
        return {"bytes": v.hex()}
    if hasattr(v, "value"):
        return {"bytes": v.value.hex()}
    return "object"

def failure(e):
    out = {"error": type(e).__name__}
    response = getattr(e, "response", None)
    if response:
        out["code"] = response["Error"]["Code"]
        if "CancellationReasons" in response:
            out["reasons"] = [r.get("Code") for r in response["CancellationReasons"]]
        if "Item" in response:
            out["item"] = plain(response["Item"])
    return out
`

// The body of the case: `setup` gives the names the steps use (t, kv, db, res, streams, Key, Attr, Decimal).
const program = (c, setup) => `${setup}

${PLAIN}

def handle():
    out = []
    db = boto3.client("dynamodb")
    res = boto3.resource("dynamodb")
    streams = boto3.client("dynamodbstreams")
    t = kv(${JSON.stringify(Object.keys(c.tables)[0])})
${indent(stepsProgram(c.steps), 4)}
    return out
`

// Why t and kv are katta's own client here: it is what most readers' code calls; db, res and streams are katta.aws.
const OURS = `from decimal import Decimal
from katta import kv, Key, Attr
from katta.aws import boto3`

async function oursDynamo(c) {
  const { runWorld, kvPart } = require('../../judge2LldKit')
  const part = { ...kvPart('store', JSON.stringify({ tables: c.tables })), component: 'aws.dynamodb' }
  const { trace, result } = await runWorld({ code: program(c, OURS), parts: [part] })
  // Why a value, not a throw: a case our world cannot run at all is a difference to list, not a broken test
  if (!result.ok || trace.error) return c.steps.map(() => ({ error: 'WorldRefused', message: JSON.stringify(result.violations || trace.error) }))
  return trace.response
}

module.exports = { program, compare: () => compareWith('dynamodb', oursDynamo) }
