// tests: twin tests of the document database against what a real MongoDB 8 answered (test/twins/mongodb).
const { test } = require('node:test')
const assert = require('node:assert')
const { twinTests } = require('./twins/family')
const { getPythonRuntime, loadLatencyTable } = require('./judge2LldKit')
const { compare } = require('./twins/mongodb/ours')

twinTests('mongodb', compare)

// Why driven with two requests by hand: the twin cases run in one request, and only two can make a write wait. The
// server holds an ordinary write until the transaction that changed the document ends; so must a race.
test('mongodb: in a race a plain write waits for the transaction holding the document', async () => {
  const runtime = await getPythonRuntime()
  const out = await runtime.evalTrusted(`
import json
from katta.clock import Clock
from katta.rand import Rand
from katta.parts.base import PartEnv, Request, CallContext, Session
from katta.parts.registry import part_class
from katta.parts.sql_race import Race, RaceWait
import katta.parts
LAT = json.loads(${JSON.stringify(JSON.stringify(loadLatencyTable()['document-database']))})

def run():
    part = part_class("document-database")("db", {"name": "db", "kind": "document-database", "config": None, "lines": {}},
                                           PartEnv(Clock(), Rand(1), LAT, None, None))
    race = Race()
    part.begin_race(race)
    a, b = Session((1, 0), None), Session((2, 0), None)

    def call(session, op, **kw):
        ctx = CallContext(part._clock, None)
        ctx.session = session
        race.pausable = session.key
        return part.handle(Request(op, (), {"collection": "items", **kw}), ctx)

    bump = {"filter": {"_id": 1}, "update": {"$inc": {"n": 1}}}
    call(a, "insert_one", document={"_id": 1, "n": 0})
    call(a, "update_one", txn=1, **bump)
    out = []
    try:
        call(b, "update_one", **bump)
    except RaceWait:
        out.append("waits")
    part.handle(Request("txn.commit", (), {"txn": 1}), _ctx(part, a))
    out.append(race.blocker(b.key) is None)
    call(b, "update_one", **bump)
    out.append(call(b, "find", filter={})[0]["n"])
    return out

def _ctx(part, session):
    ctx = CallContext(part._clock, None)
    ctx.session = session
    return ctx

run()`)
  assert.deepStrictEqual(out, ['waits', true, 2])
})
