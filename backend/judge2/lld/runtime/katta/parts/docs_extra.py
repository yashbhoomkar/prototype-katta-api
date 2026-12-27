"""The document operations beyond the first subset: replace, find-and-delete or replace, distinct, drop, bulk writes
and the aggregation pipeline (checked against MongoDB 8 by test/twins/mongodb).

Why its own mixin: docs.py is the store and its indexes and is already at the size the owner set.
"""

from ..errors import BulkWriteError, OperationFailure, WriteError
from .docs_bson import copy_out, equal, hkey, sort_key
from .docs_expr import accumulate, bad_expression, evaluate, MISSING
from .docs_query import (check_filter, check_projection, matches, project, sort_docs, upsert_seed, values_at, _get,
                         _parent, _put, _MISSING)
from .docs_schema import Collection
from .docs_update import same


class DocsExtra:
    def extra_ops(self):
        """name -> (handler, does it write), added to the part's table."""
        return {"replace_one": (self._replace_one, True), "find_one_and_delete": (self._find_one_and_delete, True),
                "find_one_and_replace": (self._find_one_and_replace, True), "distinct": (self._distinct, False),
                "drop": (self._drop_collection, True), "aggregate": (self._aggregate, False),
                "bulk_write": (self._bulk_write, True)}

    # Why: the replacement keeps the stored _id; another one is the server's immutable-field error
    def _replaced(self, old, replacement):
        if "_id" in replacement and not equal(replacement["_id"], old["_id"]):
            msg = ("After applying the update, the (immutable) field '_id' was found to have been altered to _id: "
                   f"{replacement['_id']!r}")
            raise WriteError(msg, code=66, details={"index": 0, "code": 66, "errmsg": msg})
        return {"_id": old["_id"], **{k: v for k, v in replacement.items() if k != "_id"}}

    # Why: an upsert takes the _id from the replacement, else from the filter, else a new one
    def _put_replacement(self, col, kw):
        replacement, seed = kw["replacement"], upsert_seed(kw.get("filter") or {})
        if "_id" in replacement:
            doc = dict(replacement)
        else:
            doc = {"_id": seed["_id"] if "_id" in seed else kw["make_id"](), **replacement}
        doc = {"_id": doc["_id"], **{k: v for k, v in doc.items() if k != "_id"}}
        self._put_new(col, doc)
        return doc

    def _replace_one(self, col, kw, ctx, op):
        hits = self._select(col, kw, ctx, limit=1)
        modified, upserted = 0, None
        if hits:
            key, doc = hits[0]
            new = self._replaced(doc, kw["replacement"])
            # Why `_id` matters: MongoDB 8 counts a replacement sent without it as a change even when nothing differs
            if "_id" not in kw["replacement"] or not (equal(new, doc) and all(same(new[k], doc[k]) for k in new)):
                self._replace(col, key, doc, new)
                modified = 1
        elif kw.get("upsert"):
            upserted = self._put_replacement(col, kw)["_id"]
        ctx.detail["modified"] = modified
        return {"matched": len(hits), "modified": modified, "upserted_id": upserted}

    def _find_one_and_delete(self, col, kw, ctx, op):
        spec = check_projection(kw.get("projection"))
        hits = self._select(col, kw, ctx, limit=1)
        if not hits:
            return None
        key, doc = hits[0]
        self._lock(col, key)
        self._drop(col, key, doc)
        return project(doc, spec)

    def _find_one_and_replace(self, col, kw, ctx, op):
        spec = check_projection(kw.get("projection"))
        hits = self._select(col, kw, ctx, limit=1)
        if not hits:
            if not kw.get("upsert"):
                return None
            doc = self._put_replacement(col, kw)
            return project(doc, spec) if kw.get("return_after") else None
        key, doc = hits[0]
        new = self._replaced(doc, kw["replacement"])
        self._replace(col, key, doc, new)
        return project(new if kw.get("return_after") else doc, spec)

    # Why: the values of a field over the matching documents, array elements counted one by one, each once
    def _distinct(self, col, kw, ctx, op):
        hits = self._select(col, {"filter": kw.get("filter")}, ctx)
        seen = {}
        for _, doc in hits:
            for v in values_at(doc, kw["key"]):
                if type(v) is not list:
                    seen.setdefault(hkey(v), v)
        return [copy_out(v) for v in sorted(seen.values(), key=sort_key)]

    # Why the whole collection goes, indexes too: as the server's drop
    def _drop_collection(self, col, kw, ctx, op):
        if self.open:
            raise OperationFailure("cannot drop a collection while a transaction is open", code=263)
        ctx.detail = {"collection": col.name}
        for key, doc in list(col.docs.items()):
            self._drop(col, key, doc)
        if col.container is None:
            self.collections[col.name] = Collection(col.name)
        return None

    # Why one call: a bulk write is one round trip; `ordered` stops at the first failure
    def _bulk_write(self, col, kw, ctx, op):
        ordered = kw.get("ordered", True)
        counts = {"inserted": 0, "matched": 0, "modified": 0, "deleted": 0, "upserted": 0}
        errors = []
        for index, (kind, args) in enumerate(kw["operations"]):
            try:
                if kind == "insert_one":
                    self._put_new(col, args["document"])
                    counts["inserted"] += 1
                elif kind in ("delete_one", "delete_many"):
                    counts["deleted"] += self._delete(col, args, ctx, kind)
                else:
                    handler = self._replace_one if kind == "replace_one" else self._update
                    reply = handler(col, args, ctx, kind)
                    counts["matched"] += reply["matched"]
                    counts["modified"] += reply["modified"]
                    counts["upserted"] += reply["upserted_id"] is not None
            except WriteError as err:
                errors.append({"index": index, "code": err.code, "errmsg": str(err)})
                if ordered:
                    break
        ctx.detail = {"collection": col.name, "operations": len(kw["operations"])}
        if errors:
            raise BulkWriteError("batch op errors occurred", code=65,
                                 details={"writeErrors": errors, "writeConcernErrors": [],
                                          "nInserted": counts["inserted"], "nUpserted": counts["upserted"],
                                          "nMatched": counts["matched"], "nModified": counts["modified"],
                                          "nRemoved": counts["deleted"], "upserted": []})
        return counts

    def _aggregate(self, col, kw, ctx, op):
        stages = kw["pipeline"]
        for stage in stages:
            if type(stage) is not dict or len(stage) != 1:
                raise bad_expression("A pipeline stage specification object must contain exactly one field.", 40323)
        first = stages[0] if stages else {}
        # Why the leading $match goes through the filter's path: the server uses an index for it
        filt = first.get("$match") if "$match" in first else None
        docs = [copy_out(d) for _, d in self._select(col, {"filter": filt}, ctx)]
        for stage in stages[1 if filt is not None else 0:]:
            (name, arg), = stage.items()
            docs = self._stage(name, arg, docs)
        ctx.detail["returned"] = len(docs)
        return docs

    # Why: one pipeline stage over the documents so far
    def _stage(self, name, arg, docs):
        if name == "$match":
            check_filter(arg)
            return [d for d in docs if matches(d, arg)]
        if name == "$sort":
            return sort_docs(docs, list(arg.items()))
        if name in ("$skip", "$limit"):
            if type(arg) is not int or arg < (1 if name == "$limit" else 0):
                raise bad_expression(f"invalid argument to {name} stage", 5107201 if name == "$skip" else 15958)
            return docs[arg:] if name == "$skip" else docs[:arg]
        if name == "$count":
            return [{arg: len(docs)}] if docs else []
        if name == "$group":
            return self._group(arg, docs)
        if name == "$project":
            return [self._reshape(arg, d) for d in docs]
        if name in ("$addFields", "$set"):
            out = []
            for d in docs:
                new = copy_out(d)
                for path, expr in arg.items():
                    value = evaluate(expr, d)
                    if value is not MISSING:
                        parent, last = _parent(new, path, True)
                        _put(parent, last, value)
                out.append(new)
            return out
        if name == "$unset":
            fields = [arg] if type(arg) is str else arg
            return [project(d, ("exclude", fields, True, {})) for d in docs]
        if name == "$unwind":
            path = arg if type(arg) is str else arg["path"]
            keep_empty = type(arg) is dict and bool(arg.get("preserveNullAndEmptyArrays"))
            out = []
            for d in docs:
                parent, last = _parent(d, path[1:], False)
                value = _MISSING if parent is None else _get(parent, last)
                if type(value) is list and value:
                    for element in value:
                        new = copy_out(d)
                        holder, key = _parent(new, path[1:], False)
                        _put(holder, key, element)
                        out.append(new)
                elif value is not _MISSING and value is not None and type(value) is not list:
                    out.append(d)
                elif keep_empty:
                    if type(value) is list:
                        del parent[last]
                    out.append(d)
            return out
        if name == "$lookup":
            other = self.collections.get(arg["from"])
            theirs = [] if other is None else list(other.docs.values())
            self._stats["docs_examined"] += len(theirs) * len(docs)
            for d in docs:
                mine = values_at(d, arg["localField"]) or [None]
                d[arg["as"]] = [copy_out(t) for t in theirs
                                if any(equal(a, b) for a in mine for b in values_at(t, arg["foreignField"]) or [None])]
            return docs
        raise bad_expression(f"Unrecognized pipeline stage name: '{name}'", 40324)

    def _group(self, spec, docs):
        if "_id" not in spec:
            raise bad_expression("a group specification must include an _id", 15955)
        groups = {}
        for d in docs:
            key = evaluate(spec["_id"], d)
            key = None if key is MISSING else key
            groups.setdefault(hkey(key), (key, []))[1].append(d)
        out = []
        for key, members in groups.values():
            row = {"_id": key}
            for field, rule in spec.items():
                if field == "_id":
                    continue
                if type(rule) is not dict or len(rule) != 1:
                    raise bad_expression(f"The field '{field}' must be an accumulator object", 40234)
                (op, expr), = rule.items()
                if op == "$count":
                    row[field] = len(members)
                else:
                    row[field] = accumulate(op, [evaluate(expr, d) for d in members])
            out.append(row)
        return out

    # Why: $project keeps or drops fields, or computes new ones from expressions
    def _reshape(self, spec, doc):
        flags = {k: v for k, v in spec.items() if type(v) in (int, bool)}
        computed = {k: v for k, v in spec.items() if k not in flags}
        if not computed:
            return project(doc, check_projection(flags))
        out = {}
        if flags.get("_id", True) and "_id" in doc:
            out["_id"] = doc["_id"]
        for path, expr in spec.items():
            if path in flags and not flags[path]:
                continue
            value = evaluate(f"${path}" if path in flags else expr, doc)
            if value is not MISSING:
                parent, last = _parent(out, path, True)
                _put(parent, last, copy_out(value))
        return out
