#!/usr/bin/env python3
"""Records what a REAL OpenSearch answers to the cases of test/twins/opensearch (42-COMPONENT-ALGORITHMS.md section C).

Usage: python scripts/twin-record-opensearch.py [port]   (needs opensearch-py, outside the repo, and a local server:
docker run -d -p 127.0.0.1:19200:9200 -e discovery.type=single-node -e DISABLE_SECURITY_PLUGIN=true
-e DISABLE_INSTALL_DEMO_CONFIG=true -e "OPENSEARCH_JAVA_OPTS=-Xms768m -Xmx768m" opensearchproject/opensearch:3)
Why a Python recorder: it uses the very client ours copies. Why only 127.0.0.1: the brief forbids any cloud account.
"""

import json
import pathlib
import sys

from opensearchpy import OpenSearch
from opensearchpy.exceptions import TransportError

CASES = pathlib.Path(__file__).resolve().parent.parent / "test" / "twins" / "opensearch"


# Why only these fields: scores differ in their digits (Lucene keeps lengths in one lossy byte), so the ORDER of the
# hits is compared; ids that OpenSearch makes, times and shard numbers differ by nature
def shape(name, got):
    if name == "search":
        out = {}
        hits = got.get("hits", {})
        if "total" in hits:
            out["total"] = [hits["total"]["value"], hits["total"]["relation"]]
        out["hits"] = [[h["_id"], h.get("_source"), h.get("sort"), h.get("highlight")] for h in hits.get("hits", [])]
        if "aggregations" in got:
            out["aggregations"] = got["aggregations"]
        return out
    if name in ("index", "create", "delete", "update"):
        return {"result": got["result"], "version": got["_version"]}
    if name == "get":
        return {"found": got["found"], "version": got["_version"], "source": got["_source"]}
    if name == "count":
        return {"count": got["count"]}
    if name == "mget":
        return [[d["_id"], d["found"], d.get("_source")] for d in got["docs"]]
    if name == "bulk":
        return {"errors": got["errors"],
                "items": [[op, x["status"], x.get("result"), (x.get("error") or {}).get("type")]
                          for item in got["items"] for op, x in item.items()]}
    if name == "delete_by_query":
        return {"deleted": got["deleted"]}
    if name == "exists":
        return bool(got)
    return "ok"


def call(client, name, kw):
    method = client
    for part in name.split("."):
        method = getattr(method, part)
    kw = dict(kw)
    if kw.get("body") is None:
        kw.pop("body", None)
    return shape(name, method(**kw))


def run_case(client, case):
    client.indices.delete(index="r", ignore=[404])
    # Why one shard and no copy: ours is one shard, and scores are computed per shard
    settings = {"number_of_shards": 1, "number_of_replicas": 0, "refresh_interval": case["refresh_interval"]}
    client.indices.create(index="r", body={"settings": settings, "mappings": {
        "properties": {f: {"type": t} for f, t in case["fields"].items()}}})
    client.cluster.health(index="r", wait_for_status="yellow")
    for name, kw in case["setup"]:
        call(client, name, kw)
    out = []
    for name, kw in case["steps"]:
        # Why one try per step: the reader's code carries on after a refused request
        try:
            out.append(call(client, name, kw))
        except TransportError as e:
            out.append({"error": type(e).__name__, "status": e.status_code})
        except Exception as e:
            out.append({"error": type(e).__name__})
    return out


def main():
    client = OpenSearch([{"host": "127.0.0.1", "port": int(sys.argv[1]) if len(sys.argv) > 1 else 19200}], timeout=60)
    version = client.info()["version"]["number"]
    for path in sorted(CASES.glob("*.json")):
        if path.name.endswith(".recorded.json"):
            continue
        cases = {c["name"]: run_case(client, c) for c in json.loads(path.read_text())}
        lines = ",\n".join(f"  {json.dumps(k)}: {json.dumps(v, ensure_ascii=False)}" for k, v in cases.items())
        path.with_suffix(".recorded.json").write_text(f'{{"product": "opensearch {version}", "cases": {{\n{lines}\n}}}}\n')
        print(path.name, len(cases))


if __name__ == "__main__":
    main()
