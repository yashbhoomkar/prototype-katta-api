#!/usr/bin/env python3
"""Records what a REAL columnar database (DuckDB) answers to the cases of test/twins/duckdb (42-COMPONENT-ALGORITHMS.md C).

Usage: python scripts/twin-record-duckdb.py   (needs the duckdb package, outside the repo; no server)
The data warehouses ours stands for (Redshift, BigQuery) run nowhere locally, so DuckDB settles what analytical SQL
answers; where a warehouse's documentation says otherwise, differences.yaml says so.
"""

import datetime
import decimal
import json
import pathlib

import duckdb

CASES = pathlib.Path(__file__).resolve().parent.parent / "test" / "twins" / "duckdb"


def plain(v):
    if isinstance(v, (datetime.datetime, datetime.date)):
        return str(v)
    if isinstance(v, decimal.Decimal) or isinstance(v, float):
        return {"number": round(float(v), 6)}
    return v


def run_step(db, step):
    if step[0] == "load":
        columns = list(dict.fromkeys(k for row in step[2] for k in row))
        # Why one transaction: a warehouse load is all or nothing
        db.execute("BEGIN")
        try:
            db.executemany(f"INSERT INTO {step[1]} ({', '.join(columns)}) VALUES ({', '.join('?' * len(columns))})",
                           [[row.get(c) for c in columns] for row in step[2]])
            db.execute("COMMIT")
        except Exception:
            db.execute("ROLLBACK")
            raise
        return "ok"
    done = db.execute(step[1], step[2] if len(step) > 2 else None)
    names = [d[0] for d in done.description]
    return [{n: plain(v) for n, v in zip(names, row)} for row in done.fetchall()]


def main():
    out = {}
    for case in json.loads((CASES / "cases.json").read_text()):
        db = duckdb.connect()
        for statement in filter(str.strip, case["schema"].split(";")):
            db.execute(statement)
        for step in case["setup"]:
            run_step(db, step)
        answers = []
        for step in case["steps"]:
            try:
                answers.append(run_step(db, step))
            # Why only that it failed: the two sides name their errors differently
            except Exception:
                answers.append({"error": True})
        out[case["name"]] = answers
    lines = ",\n".join(f"  {json.dumps(k)}: {json.dumps(v)}" for k, v in out.items())
    (CASES / "cases.recorded.json").write_text(f'{{"product": "duckdb {duckdb.__version__}", "cases": {{\n{lines}\n}}}}\n')
    print(len(out))


if __name__ == "__main__":
    main()
