"""The vector database simulator: collections of vectors with metadata, searched by exact nearest neighbour.

The file is `<name>.yaml`:
    collections:
      articles: {dimension: 3, metric: cosine}    # cosine, dot or euclidean

What it keeps from the real services: a fixed dimension and metric per collection, upsert by id, namespaces, a
metadata filter applied before the search, batch and top_k limits. Not modelled: approximate indexes (every query
compares every vector of the namespace, so results are exact and a query's time grows with what it compares), sparse
vectors and hybrid or text search.
"""

import heapq
import math

from ..errors import PineconeNotFoundException, PineconeApiException, ServiceException
from .base import PartConfigError, approx_bytes, config_line
from .managed import ManagedPart, settings
from .registry import register

METRICS = ("cosine", "dot", "euclidean")
# Why a set: the filter operators of the client's library that are modelled; another one is refused by name
_COMPARE = {"$eq": lambda a, b: a == b, "$ne": lambda a, b: a != b, "$gt": lambda a, b: a > b,
            "$gte": lambda a, b: a >= b, "$lt": lambda a, b: a < b, "$lte": lambda a, b: a <= b}


def _bad(reason):
    return PineconeApiException(400, reason)


def _matches(meta, flt):
    """Whether metadata passes a filter. Why a list matches if any entry does: how the services treat tag lists."""
    if not isinstance(flt, dict):
        raise _bad("filter must be a dictionary")
    for key, want in flt.items():
        if key in ("$and", "$or"):
            if not isinstance(want, list) or not want:
                raise _bad(f"{key} takes a non-empty list of filters")
            results = (_matches(meta, f) for f in want)
            if not (all(results) if key == "$and" else any(results)):
                return False
            continue
        if key.startswith("$"):
            raise _bad(f"the filter operator {key} is not available")
        have = meta.get(key)
        values = have if isinstance(have, list) else [have]
        for op, arg in (want.items() if isinstance(want, dict) else (("$eq", want),)):
            if op == "$exists":
                ok = (key in meta) == bool(arg)
            elif op in ("$in", "$nin"):
                if not isinstance(arg, list):
                    raise _bad(f"{op} takes a list")
                ok = (key in meta and any(v in arg for v in values)) != (op == "$nin")
            elif op in _COMPARE:
                try:
                    ok = any(_COMPARE[op](v, arg) for v in values) if key in meta else op == "$ne"
                    if op == "$ne" and key in meta:
                        ok = all(v != arg for v in values)
                except TypeError:
                    ok = False
            else:
                raise _bad(f"the filter operator {op} is not available")
            if not ok:
                return False
    return True


@register("vector-database")
class VectorPart(ManagedPart):
    def __init__(self, name, spec, env):
        self._lat = env.latency
        super().__init__(name, env, self._lat["write_ms"])
        declared = settings(spec, {"collections"}).get("collections") or {}
        line = config_line(spec.get("lines"), "collections")
        if not isinstance(declared, dict):
            raise PartConfigError("collections maps a name to {dimension, metric}", line)
        self.collections = {}
        for cname, raw in declared.items():
            at = config_line(spec.get("lines"), "collections", cname)
            if not isinstance(raw, dict) or set(raw) - {"dimension", "metric"}:
                raise PartConfigError(f"collection {cname}: it takes dimension and metric", at)
            # Why by service: Vector Search's documented default distance is the dot product, the others' is cosine
            usual = "dot" if spec.get("component") == "gcp.vector-search" else "cosine"
            dim, metric = raw.get("dimension"), raw.get("metric", usual)
            if type(dim) is not int or not 1 <= dim <= self._lat["dimension_max"]:
                raise PartConfigError(f"collection {cname}: dimension is a whole number from 1 to "
                                      f"{self._lat['dimension_max']}", at)
            if metric not in METRICS:
                raise PartConfigError(f"collection {cname}: metric is {', '.join(METRICS)}", at)
            self.collections[cname] = (dim, metric)
        # collection -> namespace -> id -> (values, metadata, length of the vector)
        self._data = {c: {} for c in self.collections}
        self._stats = {"requests": 0, "queries": 0, "written": 0, "compared": 0}

    def _down_error(self, url):
        return ServiceException(503, f"could not connect to {url}")

    def _slow_error(self, url):
        return ServiceException(504, f"read timed out: {url}")

    def handle(self, request, ctx):
        ctx.operation = request.op
        self._open(ctx)
        self._stats["requests"] += 1
        collection, namespace, *args = request.args
        if collection not in self.collections:
            raise PineconeNotFoundException(404, f"index {collection!r} is not declared in {self.name}.yaml")
        dim, metric = self.collections[collection]
        spaces = self._data[collection]
        rows = spaces.get(namespace, {})
        if request.op == "upsert":
            return self._upsert(ctx, dim, spaces.setdefault(namespace, {}), args[0])
        if request.op == "fetch":
            ids = self._ids(args[0], self._lat["get_max"])
            ctx.latency_us += (self._lat["read_ms"] - self._lat["write_ms"]) * 1000
            return {i: self._record(i, rows[i]) for i in ids if i in rows}
        if request.op == "fetch_list":
            return self._list(ctx, spaces, namespace, *args)
        if request.op == "delete":
            return self._delete(ctx, rows, *args)
        if request.op == "describe_index_stats":
            return {"dimension": dim, "total_vector_count": sum(map(len, spaces.values())),
                    "namespaces": {n: {"vector_count": len(r)} for n, r in spaces.items() if r}}
        return self._query(ctx, dim, metric, rows, *args)

    def _ids(self, ids, most):
        if not isinstance(ids, list) or not 1 <= len(ids) <= most:
            raise _bad(f"give 1 to {most} ids")
        if not all(isinstance(i, str) and i for i in ids):
            raise _bad("an id is a non-empty string")
        return ids

    def _vector(self, values, dim):
        if not isinstance(values, list) or not all(type(v) in (int, float) and math.isfinite(v) for v in values):
            raise _bad("values must be a list of numbers")
        if len(values) != dim:
            raise _bad(f"vector dimension {len(values)} does not match the dimension of the index {dim}")
        return values

    def _upsert(self, ctx, dim, rows, vectors):
        """All checked before any is stored: a refused batch changes nothing."""
        if not 1 <= len(vectors) <= self._lat["upsert_max"]:
            raise _bad(f"an upsert takes 1 to {self._lat['upsert_max']} vectors")
        new = {}
        for key, values, meta in vectors:
            self._ids([key], 1)
            self._vector(values, dim)
            if not isinstance(meta, dict) or approx_bytes(meta) > self._lat["metadata_max_bytes"]:
                raise _bad(f"metadata is a dictionary of at most {self._lat['metadata_max_bytes']} bytes")
            new[key] = (values, meta, math.hypot(*values))
        rows.update(new)
        ctx.units = len(vectors)
        self._stats["written"] += len(vectors)
        return {"upserted_count": len(vectors)}

    def _delete(self, ctx, rows, ids, delete_all, flt):
        if sum((ids is not None, delete_all, flt is not None)) != 1:
            raise _bad("give exactly one of ids, delete_all or filter")
        if ids is not None:
            gone = self._ids(ids, self._lat["upsert_max"])
        else:
            gone = [k for k, row in rows.items() if delete_all or _matches(row[1], flt)]
        for key in gone:
            rows.pop(key, None)
        ctx.units = max(1, len(gone))
        return {}

    def _record(self, key, row):
        return {"id": key, "values": list(row[0]), "metadata": _copy(row[1])}

    def _query(self, ctx, dim, metric, rows, vector, key, top_k, flt, with_values, with_metadata):
        if type(top_k) is not int or not 1 <= top_k <= self._lat["top_k_max"]:
            raise _bad(f"top_k is a whole number from 1 to {self._lat['top_k_max']}")
        if (vector is None) == (key is None):
            raise _bad("give exactly one of vector or id")
        if key is not None:
            if key not in rows:
                return []
            vector = rows[key][0]
        self._vector(vector, dim)
        kept = [(k, row) for k, row in rows.items() if flt is None or _matches(row[1], flt)]
        length = math.hypot(*vector)

        def score(row):
            values, _, norm = row
            if metric == "euclidean":
                return sum((a - b) * (a - b) for a, b in zip(vector, values))
            product = sum(a * b for a, b in zip(vector, values))
            return product if metric == "dot" else (product / (norm * length) if norm and length else 0.0)

        # Why ids break ties: the same data must give the same answer on every run
        sign = 1 if metric == "euclidean" else -1
        best = heapq.nsmallest(top_k, ((sign * score(row), k) for k, row in kept))
        ctx.latency_us += round((self._lat["query_ms"] - self._lat["write_ms"] + len(rows) * self._lat["compare_ms"])
                                * 1000)
        ctx.detail = {"compared": len(rows), "matched": len(best)}
        self._stats["queries"] += 1
        self._stats["compared"] += len(rows)
        out = []
        for signed, k in best:
            match = {"id": k, "score": sign * signed}
            if with_values:
                match["values"] = list(rows[k][0])
            if with_metadata:
                match["metadata"] = _copy(rows[k][1])
            out.append(match)
        return out

    def flush(self):
        for spaces in self._data.values():
            spaces.clear()

    def snapshot(self):
        return {"collections": {c: {n: {k: self._record(k, row) for k, row in rows.items()}
                                    for n, rows in spaces.items()} for c, spaces in self._data.items()}}

    def sizes(self):
        return {c: sum(map(len, spaces.values())) for c, spaces in self._data.items()}

    def stats(self):
        return dict(self._stats)


def _copy(meta):
    """Metadata is one level deep: values are scalars or lists."""
    return {k: list(v) if isinstance(v, list) else v for k, v in meta.items()}
