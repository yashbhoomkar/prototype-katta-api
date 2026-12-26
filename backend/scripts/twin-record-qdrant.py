#!/usr/bin/env python3
"""Records what a REAL vector database (Qdrant) answers to the cases of test/twins/qdrant (42-COMPONENT-ALGORITHMS.md C).

Usage: python scripts/twin-record-qdrant.py [port]   (needs qdrant-client, outside the repo, and a local server:
docker run -d -p 127.0.0.1:16333:6333 qdrant/qdrant)
Ours is shaped like Pinecone's client, so each call is translated: the recording settles what a vector search itself
does (order, scores, filters, replace, delete), not the client's names. Why only 127.0.0.1: no cloud account.
"""

import json
import pathlib
import sys
import uuid

from qdrant_client import QdrantClient, models

CASES = pathlib.Path(__file__).resolve().parent.parent / "test" / "twins" / "qdrant"
METRICS = {"cosine": models.Distance.COSINE, "dot": models.Distance.DOT, "euclidean": models.Distance.EUCLID}


# Why: Qdrant takes only numbers and UUIDs as ids, so the text id travels in the payload
def pid(key):
    return str(uuid.uuid5(uuid.NAMESPACE_URL, key))


# Why numbers rounded to 4 places: Qdrant keeps 32-bit numbers
def near(x):
    return round(float(x), 4)


def meta_of(payload):
    return {k: v for k, v in payload.items() if k != "_id"}


def field(key, op, arg):
    at = lambda **kw: models.FieldCondition(key=key, **kw)
    # Why two shapes of "equal": Qdrant matches text, whole numbers and booleans, but not text against a number
    match = lambda v: at(match=models.MatchValue(value=v))
    if op == "$eq":
        return match(arg)
    if op == "$in":
        return at(match=models.MatchAny(any=arg))
    if op in ("$ne", "$nin"):
        return models.Filter(must_not=[match(arg) if op == "$ne" else at(match=models.MatchAny(any=arg))])
    if op == "$exists":
        # Why is_empty: it is Qdrant's test for a field that is not there (or holds an empty list)
        empty = models.IsEmptyCondition(is_empty=models.PayloadField(key=key))
        return models.Filter(must_not=[empty]) if arg else models.Filter(must=[empty])
    return at(range=models.Range(**{op[1:]: arg}))


def filter_of(flt):
    must = []
    for key, want in flt.items():
        if key == "$and":
            must += [filter_of(f) for f in want]
        elif key == "$or":
            must.append(models.Filter(should=[filter_of(f) for f in want]))
        else:
            for op, arg in (want.items() if isinstance(want, dict) else (("$eq", want),)):
                must.append(field(key, op, arg))
    return models.Filter(must=must)


def run_step(client, op, kw):
    if op == "upsert":
        points = [models.PointStruct(id=pid(v["id"]), vector=v["values"],
                                     payload={**v.get("metadata", {}), "_id": v["id"]}) for v in kw["vectors"]]
        client.upsert("x", points, wait=True)
        return {"upserted_count": len(points)}
    if op == "fetch":
        found = client.retrieve("x", [pid(i) for i in kw["ids"]], with_payload=True, with_vectors=True)
        return {p.payload["_id"]: {"values": [near(x) for x in p.vector], "metadata": meta_of(p.payload)} for p in found}
    if op == "delete":
        if kw.get("delete_all"):
            selector = models.FilterSelector(filter=models.Filter())
        elif "filter" in kw:
            selector = models.FilterSelector(filter=filter_of(kw["filter"]))
        else:
            selector = models.PointIdsList(points=[pid(i) for i in kw["ids"]])
        client.delete("x", selector, wait=True)
        return {}
    got = client.query_points("x", query=kw["vector"], limit=kw["top_k"], with_payload=True,
                              with_vectors=kw.get("include_values", False),
                              query_filter=filter_of(kw["filter"]) if "filter" in kw else None,
                              search_params=models.SearchParams(exact=True))
    out = []
    for p in got.points:
        row = [p.payload["_id"], near(p.score)]
        if kw.get("include_metadata"):
            row.append(meta_of(p.payload))
        if kw.get("include_values"):
            row.append([near(x) for x in p.vector])
        out.append(row)
    return out


def main():
    client = QdrantClient(url=f"http://127.0.0.1:{sys.argv[1] if len(sys.argv) > 1 else 16333}")
    version = client.info().version
    for path in sorted(CASES.glob("*.json")):
        if path.name.endswith(".recorded.json"):
            continue
        out = {}
        for case in json.loads(path.read_text()):
            if client.collection_exists("x"):
                client.delete_collection("x")
            client.create_collection("x", models.VectorParams(size=3, distance=METRICS[case["metric"]]))
            for op, kw in case["setup"]:
                run_step(client, op, kw)
            answers = []
            for op, kw in case["steps"]:
                try:
                    answers.append(run_step(client, op, kw))
                # Why only that it failed: the two clients name their errors differently
                except Exception:
                    answers.append({"error": True})
            out[case["name"]] = answers
        lines = ",\n".join(f"  {json.dumps(k)}: {json.dumps(v)}" for k, v in out.items())
        path.with_suffix(".recorded.json").write_text(f'{{"product": "qdrant {version}", "cases": {{\n{lines}\n}}}}\n')
        print(path.name, len(out))


if __name__ == "__main__":
    main()
