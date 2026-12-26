#!/usr/bin/env python3
"""Records what a REAL InfluxDB 2 answers to the cases of test/twins/influxdb (42-COMPONENT-ALGORITHMS.md section C).

Usage: python scripts/twin-record-influxdb.py [port]   (needs influxdb-client, outside the repo, and a local server:
docker run -d -p 127.0.0.1:18086:8086 -e DOCKER_INFLUXDB_INIT_MODE=setup -e DOCKER_INFLUXDB_INIT_USERNAME=test
-e DOCKER_INFLUXDB_INIT_PASSWORD=testtest1 -e DOCKER_INFLUXDB_INIT_ORG=twin -e DOCKER_INFLUXDB_INIT_BUCKET=b
-e DOCKER_INFLUXDB_INIT_ADMIN_TOKEN=test influxdb:2.7)
Ours takes a query as keyword arguments, so each is written here as the Flux it stands for. Why only 127.0.0.1: no cloud
account.
"""

import datetime
import json
import pathlib
import sys

from influxdb_client import BucketRetentionRules, InfluxDBClient, Point, WritePrecision
from influxdb_client.client.write_api import SYNCHRONOUS
from influxdb_client.rest import ApiException

CASES = pathlib.Path(__file__).resolve().parent.parent / "test" / "twins" / "influxdb"
# Why a whole hour two hours back: windows are aligned the same way in every run, and nothing lies in the future
BASE = datetime.datetime.now(datetime.timezone.utc).replace(minute=0, second=0, microsecond=0) - datetime.timedelta(hours=2)


def at(seconds):
    return BASE + datetime.timedelta(seconds=seconds)


def offset(when):
    return int((when - BASE).total_seconds())


def number(v):
    return {"float": repr(round(v, 9))} if isinstance(v, float) else v


def write(api, bucket, points):
    batch = []
    for p in points:
        point = Point(p["measurement"])
        for k, v in p["tags"].items():
            point.tag(k, v)
        for k, v in p["fields"].items():
            point.field(k, v)
        batch.append(point.time(at(p["time"]), WritePrecision.S))
    api.write(bucket=bucket, record=batch)
    return "ok"


def flux(bucket, measurement, start, stop, kw):
    out = [f'from(bucket: "{bucket}")', f"|> range(start: {at(start).isoformat()}, stop: {at(stop).isoformat()})",
           f'|> filter(fn: (r) => r._measurement == "{measurement}")']
    for k, v in (kw.get("tags") or {}).items():
        out.append(f'|> filter(fn: (r) => r.{k} == "{v}")')
    if kw.get("field"):
        out.append(f'|> filter(fn: (r) => r._field == "{kw["field"]}")')
    if kw.get("every"):
        out.append(f'|> aggregateWindow(every: {kw["every"]}, fn: {kw["fn"]}, createEmpty: false)')
    elif kw.get("fn"):
        out.append(f'|> {kw["fn"]}()')
    return " ".join(out)


def query(api, args):
    bucket, measurement, start, stop, kw = args
    out = []
    for table in api.query(flux(bucket, measurement, start, stop, kw)):
        for r in table.records:
            v = r.values
            tags = {k: x for k, x in v.items() if k not in ("result", "table") and not k.startswith("_")}
            # Why count and sum of no time: an aggregate over the whole range has no _time of its own
            out.append([v["_field"], tags, offset(v["_time"]) if "_time" in v else None, number(v["_value"])])
    return out


def main():
    client = InfluxDBClient(url=f"http://127.0.0.1:{sys.argv[1] if len(sys.argv) > 1 else 18086}", token="test", org="twin")
    version = client.ping() and client.version()
    buckets, writer, reader = client.buckets_api(), client.write_api(write_options=SYNCHRONOUS), client.query_api()
    out = {}
    for case in json.loads((CASES / "cases.json").read_text()):
        for name, keep in (("b", 0), ("short", 3600 * 24)):
            found = buckets.find_bucket_by_name(name)
            if found:
                buckets.delete_bucket(found)
            buckets.create_bucket(bucket_name=name, org="twin",
                                  retention_rules=BucketRetentionRules(type="expire", every_seconds=keep))
        answers = []
        for step in case["steps"]:
            try:
                answers.append(write(writer, *step[1:]) if step[0] == "write" else query(reader, step[1:]))
            except ApiException as e:
                answers.append({"error": "ApiException", "status": e.status})
        out[case["name"]] = answers
    lines = ",\n".join(f"  {json.dumps(k)}: {json.dumps(v)}" for k, v in out.items())
    (CASES / "cases.recorded.json").write_text(f'{{"product": "influxdb {version}", "cases": {{\n{lines}\n}}}}\n')
    print(len(out), version)


if __name__ == "__main__":
    main()
