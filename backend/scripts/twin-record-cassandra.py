#!/usr/bin/env python3
"""Records what a REAL Cassandra answers to the cases of test/twins/cassandra (42-COMPONENT-ALGORITHMS.md section C).

Usage: python scripts/twin-record-cassandra.py [port]   (needs cassandra-driver, outside the repo, and a local server:
docker run -d -p 127.0.0.1:19042:9042 -e MAX_HEAP_SIZE=768M -e HEAP_NEWSIZE=200M cassandra:5)
Why a Python recorder: it uses the very driver whose shapes our `cql` client copies. Why only 127.0.0.1: the brief
forbids any cloud account.
"""

import datetime
import json
import pathlib
import sys
import time
import uuid

from cassandra.cluster import Cluster, ResultSet
from cassandra.query import BatchStatement, SimpleStatement

CASES = pathlib.Path(__file__).resolve().parent.parent / "test" / "twins" / "cassandra"


# Why the same shapes as ours.js: the comparison is step by step on plain JSON
def plain(v):
    if v is None or isinstance(v, (bool, str)):
        return v
    if isinstance(v, int):
        return v if abs(v) <= 2 ** 53 else {"bigint": str(v)}
    if isinstance(v, float):
        return {"float": str(int(v)) if v == int(v) else repr(v)}
    if isinstance(v, datetime.datetime):
        return {"datetime": v.isoformat()}
    if isinstance(v, uuid.UUID):
        return {"uuid": str(v)}
    if isinstance(v, (bytes, bytearray)):
        return {"bytes": bytes(v).hex()}
    if hasattr(v, "items"):
        return {"map": [[plain(k), plain(x)] for k, x in v.items()]}
    # Why sorted: a CQL set comes back in its own order, which our side copies
    return [plain(x) for x in v]


def value(v):
    """A case's parameter as a Python value."""
    if isinstance(v, list):
        return [value(x) for x in v]
    if isinstance(v, dict):
        if "$uuid" in v:
            return uuid.UUID(v["$uuid"])
        if "$dt" in v:
            return datetime.datetime(1970, 1, 1) + datetime.timedelta(milliseconds=v["$dt"])
        if "$bytes" in v:
            return bytes.fromhex(v["$bytes"])
        if "$tuple" in v:
            from cassandra.query import ValueSequence
            return ValueSequence(v["$tuple"])
    return v


# Why column names too: the reader reads rows by name, and a lightweight transaction's columns depend on the outcome
def table(rows):
    names = rows.column_names
    if names is None:
        return "ok"
    return {"columns": list(names), "rows": [[plain(x) for x in r] for r in rows.current_rows]}


def run_step(session, step):
    if "batch" in step:
        batch = BatchStatement()
        for text, params in step["batch"]:
            batch.add(SimpleStatement(text), value(params))
        return table(session.execute(batch))
    params = step.get("named")
    if params is None and "params" in step:
        params = [value(p) for p in step["params"]]
    if step.get("prepared"):
        return table(session.execute(session.prepare(step["cql"]).bind(params if params is not None else [])))
    if "fetch_size" in step:
        statement = SimpleStatement(step["cql"], fetch_size=step["fetch_size"])
        got = session.execute(statement, params)
        if step.get("iterate"):
            return [plain(r[0]) for r in got]
        pages = []
        while True:
            pages.append({"rows": [plain(r[0]) for r in got.current_rows], "more": bool(got.has_more_pages)})
            if not got.has_more_pages:
                return pages
            # Why with the state and a new call: a web handler hands the state to the client and reads the next page later
            got = session.execute(statement, params, paging_state=got.paging_state)
    return table(session.execute(step["cql"], params))


def run_case(session, number, case):
    space = f"twin_{number}"
    session.execute(f"DROP KEYSPACE IF EXISTS {space}")
    session.execute(f"CREATE KEYSPACE {space} WITH replication = {{'class': 'SimpleStrategy', 'replication_factor': 1}}")
    session.set_keyspace(space)
    for text in case["schema"].split(";"):
        if text.strip():
            session.execute(text)
    for text, params in case["setup"]:
        session.execute(text, None if params is None else [value(p) for p in params])
    out = []
    for step in case["steps"]:
        if "wait" in step:
            time.sleep(step["wait"] / 1000)
            continue
        # Why one try per step: the reader's code carries on after a refused statement
        try:
            out.append(run_step(session, step))
        except Exception as e:
            out.append({"error": type(e).__name__, "message": str(e)[:300]})
    session.execute(f"DROP KEYSPACE {space}")
    return out


def main():
    cluster = Cluster(["127.0.0.1"], port=int(sys.argv[1]) if len(sys.argv) > 1 else 19042)
    session = cluster.connect()
    session.default_timeout = 60
    version = session.execute("SELECT release_version FROM system.local").one()[0]
    number = 0
    for path in sorted(CASES.glob("*.json")):
        if path.name.endswith(".recorded.json"):
            continue
        cases = {}
        for case in json.loads(path.read_text()):
            number += 1
            cases[case["name"]] = run_case(session, number, case)
        lines = ",\n".join(f"  {json.dumps(k)}: {json.dumps(v, ensure_ascii=False)}" for k, v in cases.items())
        path.with_suffix(".recorded.json").write_text(f'{{"product": "cassandra {version}", "cases": {{\n{lines}\n}}}}\n')
        print(path.name, len(cases))
    cluster.shutdown()


if __name__ == "__main__":
    main()
