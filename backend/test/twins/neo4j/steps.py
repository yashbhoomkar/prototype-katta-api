# The part of the Neo4j twin that both sides run word for word: our world (ours.js) and the real server
# (scripts/twin-record-neo4j.py). Why one file: a difference must come from the database, never from the two programs.
# `g` is the driver-shaped client and `Node` / `Relationship` are that side's result classes.


# Why this shape: ids differ by nature, so a node is its labels and properties and a relationship its type and properties
def plain(v):
    if isinstance(v, Relationship):
        return {"rel": v.type, "props": plain(dict(v.items()))}
    if isinstance(v, Node):
        return {"node": sorted(v.labels), "props": plain(dict(v.items()))}
    if isinstance(v, float):
        return {"float": str(int(v)) if v == int(v) else repr(round(v, 9))}
    if isinstance(v, (list, tuple)):
        return [plain(x) for x in v]
    if isinstance(v, dict):
        return {k: plain(v[k]) for k in sorted(v)}
    return v


_COUNTERS = ("nodes_created", "nodes_deleted", "relationships_created", "relationships_deleted", "properties_set",
             "labels_added", "contains_updates")


# Why one branch per way of reading: these are the ways reader code takes an answer out of the driver
def run_step(step):
    query, params = step[0], step[1] if len(step) > 1 else {}
    how = step[2] if len(step) > 2 else "rows"
    with g.session() as session:
        if how == "execute_query":
            records, summary, keys = g.execute_query(query, params)
            return {"keys": list(keys), "rows": [plain(r.values()) for r in records]}
        if how == "kwargs":
            result = session.run(query, **params)
        else:
            result = session.run(query, params)
        if how == "data":
            return plain(result.data())
        if how == "single":
            one = result.single()
            return None if one is None else plain(one.data())
        if how == "value":
            return plain([r.get(step[3], "absent") for r in result])
        if how == "counters":
            counters = result.consume().counters
            return {n: getattr(counters, n) for n in _COUNTERS if getattr(counters, n)}
        keys = list(result.keys())
        return {"keys": keys, "rows": [plain(r.values()) for r in result]}


def run_case(case):
    for step in case["setup"]:
        run_step(step)
    out = []
    for step in case["steps"]:
        # Why one try per step: the reader's code carries on after a refused statement
        try:
            out.append(run_step(step))
        except Exception as e:
            out.append({"error": type(e).__name__, "code": getattr(e, "code", None)})
    return out
