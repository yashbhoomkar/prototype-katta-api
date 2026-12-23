"""The object store's state that only Google's Cloud Storage library can reach: generations and metagenerations with
their preconditions, holds, soft delete and restore, compose, rewrite and move (23-LLD-JUDGE-PLAN.md section 13).

Why apart from blob.py and loaded on the first such call: the generic S3 client has none of this, and a design without
a provider library must build and run exactly as before. Rules from cloud.google.com/storage/docs
(request preconditions, soft delete, object holds), read 2026-12-23.
"""

import base64
import hashlib
import re
from bisect import bisect_left

from ..errors import ClientError

# Why 7 days: Cloud Storage's default soft delete retention, which every new bucket has
_SOFT_DELETE_MS = 7 * 86_400_000
# Why 32 and 1000: the service's limits for the sources of one compose and the entries of one listing page
_COMPOSE_MAX, _MAX_LIST = 32, 1000
# Why these: what a patch may change besides metadata and content type
_SETTINGS = ("content_encoding", "content_disposition", "content_language", "cache_control", "custom_time",
             "storage_class", "temporary_hold", "event_based_hold")


class BlobGcs:
    """Per part: the soft-deleted objects, and the handlers added to the part's operation table."""

    # Why the part itself: writes go through its one `_save`, so ETag, expiry and counters are the generic ones
    def __init__(self, part):
        self.p = part
        self.writes = 0      # tells apart two writes of one millisecond in their generations
        self.deleted = {}    # (bucket, key) -> {generation: (StoredObject, deleted at ms)}

    # Why the labels: the meter reads "Get/Head/List..." as a read, and the trace shows what the request is
    def table(self):
        ops = {"get": (self.get, False, "GetObject"), "head": (self.head, False, "HeadObject"),
               "put": (self.put, True, "PutObject"), "delete": (self.delete, True, "DeleteObject"),
               "patch": (self.patch, True, "PatchObject"), "list": (self.list, False, "ListObjectsV2"),
               "compose": (self.compose, True, "ComposeObject"), "rewrite": (self.rewrite, True, "CopyObject"),
               "move": (self.move, True, "MoveObject"), "restore": (self.restore, True, "RestoreObject"),
               "bucket": (self.bucket, False, "GetBucket"), "account": (self.account, False, "ListBuckets"),
               "batch": (self.batch, True, "Batch")}
        return {f"gcs.{name}": op for name, op in ops.items()}

    def clear(self):
        """For the `flush` fault: nothing outlives the live objects."""
        self.deleted.clear()

    # ---- generations and preconditions --------------------------------------------------------------------------------
    def info(self, obj):
        """What an object written by any client is to Cloud Storage. Why on first use: generic writes stay untouched."""
        native = obj.native
        if native is None:
            native = obj.native = {}
        if "gen" not in native:
            self.writes += 1
            # Why from the write's time: a generation is a number that grows with every write, shown as microseconds
            native.update(gen=obj.modified_ms * 1000 + self.writes % 1000, metagen=1, updated=obj.modified_ms,
                          created=obj.modified_ms)
        return native

    # Why: counts lost preconditions and missing objects for the meter, as the generic calls do
    def fail(self, op, code, message, status):
        if status == 412:
            self.p._stats["precondition_failed"] += 1
        elif status == 404:
            self.p._stats["not_found"] += 1
        return self.p._error(op, code, message, status)

    # Why one text: the service's own, with the object's full name
    def missing(self, op, bucket, key):
        return self.fail(op, "NotFound", f"No such object: {bucket.name}/{key}", 404)

    # Why: changes with content or metadata, which the two numbers cover
    def etag(self, obj):
        native = self.info(obj)
        return base64.b64encode(b"%d/%d" % (native["gen"], native["metagen"])).decode("ascii")

    def check(self, obj, cond, op, write, prefix="if_"):
        """The request's preconditions against the object as it is (None: there is none). Why here: one atomic call
        checks and writes, so of two writers holding one generation exactly one wins."""
        if not cond:
            return
        generation = 0 if obj is None else self.info(obj)["gen"]
        metagen = None if obj is None else self.info(obj)["metagen"]
        etag = None if obj is None else self.etag(obj)

        # Why 304 for a read's "not match": it answers a cache, while a write is simply refused
        def unmet(status=412):
            return self.fail(op, "ConditionNotMet", "At least one of the pre-conditions you specified did not hold.",
                             status)

        for name, have, wanted in (("generation_match", generation, cond.get(prefix + "generation_match")),
                                   ("metageneration_match", metagen, cond.get(prefix + "metageneration_match"))):
            if wanted is not None and have != wanted:
                raise unmet()
        if cond.get(prefix + "etag_match") is not None and etag not in cond[prefix + "etag_match"]:
            raise unmet()
        for have, wanted in ((generation, cond.get(prefix + "generation_not_match")),
                             (metagen, cond.get(prefix + "metageneration_not_match"))):
            if wanted is not None and have == wanted:
                raise unmet(412 if write else 304)
        if etag is not None and etag in (cond.get(prefix + "etag_not_match") or ()):
            raise unmet(412 if write else 304)

    def held(self, obj, op):
        """A held object is neither deleted nor overwritten."""
        native = self.info(obj)
        for hold, words in (("temporary_hold", "Temporary"), ("event_based_hold", "Event-Based")):
            if native.get(hold):
                raise self.fail(op, "Forbidden", f"Object is under active {words} hold and cannot be deleted, "
                                                 "overwritten or archived", 403)

    # ---- soft delete -----------------------------------------------------------------------------------------------
    def kept(self, bucket, key):
        """The soft-deleted generations of one name that the retention still holds."""
        held = self.deleted.get((bucket.name, key))
        if not held:
            return {}
        now = self.p._clock.epoch_ms
        for generation in [g for g, (_, at) in held.items() if now - at >= _SOFT_DELETE_MS]:
            del held[generation]
        return held

    # Why: what a delete or overwrite keeps for the soft delete window
    def bury(self, bucket, key, obj):
        self.deleted.setdefault((bucket.name, key), {})[self.info(obj)["gen"]] = (obj, self.p._clock.epoch_ms)

    def find(self, bucket, params, op, soft=True):
        """The object a read or delete names: the live one, the live one of that generation, or a soft-deleted one."""
        key, generation = params["Key"], params.get("Generation")
        if soft and params.get("SoftDeleted"):
            entry = self.kept(bucket, key).get(generation)
            if entry is None:
                raise self.missing(op, bucket, key)
            return entry[0]
        obj = bucket.objects.get(key)
        if obj is None or (generation is not None and self.info(obj)["gen"] != generation):
            raise self.missing(op, bucket, key)
        return obj

    # ---- shapes ---------------------------------------------------------------------------------------------------
    def props(self, bucket, key, obj, deleted_ms=None):
        """Everything a properties, listing or write answer is made from."""
        native = self.info(obj)
        md5 = native.get("md5")
        if md5 is None:
            # Why kept: computed once per object, not once per read
            md5 = native["md5"] = base64.b64encode(hashlib.md5(obj.body).digest()).decode("ascii")
        out = {"name": key, "bucket": bucket.name, "generation": native["gen"], "metageneration": native["metagen"],
               "size": len(obj.body), "content_type": obj.content_type, "metadata": dict(obj.metadata) or None,
               "etag": self.etag(obj), "md5_hash": md5, "time_created": self.p._modified(native["created"]),
               "updated": self.p._modified(native["updated"]), "component_count": native.get("components")}
        for name in _SETTINGS:
            out[name] = native.get(name)
        out["storage_class"] = out["storage_class"] or "STANDARD"
        if deleted_ms is not None:
            out["soft_delete_time"] = self.p._modified(deleted_ms)
            out["hard_delete_time"] = self.p._modified(deleted_ms + _SOFT_DELETE_MS)
        return out

    def save(self, bucket, key, body, content_type, metadata, settings, op):
        """One write through the part's own `_save`, after the object it replaces is checked for a hold and kept."""
        old = bucket.objects.get(key)
        if old is not None:
            self.held(old, op)
            self.bury(bucket, key, old)
        obj = self.p._save(bucket, key, body, content_type, {k: v for k, v in (metadata or {}).items()
                                                             if v is not None})
        self.info(obj).update({k: v for k, v in (settings or {}).items() if v is not None})
        return obj

    # ---- operations -------------------------------------------------------------------------------------------------
    def head(self, bucket, params, ctx, op):
        key = params["Key"]
        ctx.detail = {"bucket": bucket.name, "key": key, "found": key in bucket.objects}
        obj = self.find(bucket, params, op)
        self.check(obj, params.get("Cond"), op, write=False)
        deleted = self.kept(bucket, key)[self.info(obj)["gen"]][1] if params.get("SoftDeleted") else None
        return self.props(bucket, key, obj, deleted)

    # Why: a download: preconditions first, then the range
    def get(self, bucket, params, ctx, op):
        key = params["Key"]
        ctx.detail = {"bucket": bucket.name, "key": key, "found": key in bucket.objects}
        obj = self.find(bucket, params, op)
        self.check(obj, params.get("Cond"), op, write=False)
        start, end, body = params.get("Start"), params.get("End"), obj.body
        if start is not None or end is not None:
            # Why: `end` is the last byte wanted; a negative start counts from the back
            start = start or 0
            if start >= len(body) > 0:
                raise self.fail(op, "InvalidRange", "Requested range not satisfiable.", 416)
            body = body[start:None if end is None else end + 1]
        self.p._stats["bytes_read"] += len(body)
        return {**self.props(bucket, key, obj), "Body": body}

    # Why: an upload replaces the object in one step, after its preconditions
    def put(self, bucket, params, ctx, op):
        key, body = params["Key"], params["Body"]
        ctx.detail = {"bucket": bucket.name, "key": key, "size": len(body), "conditional": "Cond" in params}
        self.check(bucket.objects.get(key), params.get("Cond"), op, write=True)
        obj = self.save(bucket, key, body, params["ContentType"], params.get("Metadata"), params.get("Settings"), op)
        self.p._stats["bytes_written"] += len(body)
        return self.props(bucket, key, obj)

    def delete(self, bucket, params, ctx, op):
        """Delete the live object (kept for the soft delete retention); a missing one is an error, unlike S3."""
        key = params["Key"]
        ctx.detail = {"bucket": bucket.name, "key": key, "existed": key in bucket.objects}
        obj = self.find(bucket, params, op, soft=False)
        self.check(obj, params.get("Cond"), op, write=True)
        self.held(obj, op)
        self.bury(bucket, key, obj)
        self.p._remove(bucket, key)
        self.p._expiry.remove((bucket.name, key))
        return {}

    def patch(self, bucket, params, ctx, op):
        """Change metadata and headers without rewriting the bytes: a new metageneration, the same generation."""
        key = params["Key"]
        ctx.detail = {"bucket": bucket.name, "key": key}
        obj = self.find(bucket, params, op, soft=False)
        self.check(obj, params.get("Cond"), op, write=True)
        native, changes = self.info(obj), params["Changes"]
        if "metadata" in changes:
            given = changes["metadata"]
            # Why merged: PATCH keeps the keys it does not name, a None value removes one; an update replaces all
            merged = {} if given is None or params.get("Replace") else dict(obj.metadata)
            for k, v in (given or {}).items():
                merged.pop(k, None) if v is None else merged.__setitem__(k, v)
            obj.metadata = merged
        if "content_type" in changes:
            obj.content_type = changes["content_type"] or "application/octet-stream"
        for name in _SETTINGS:
            if name in changes:
                native[name] = changes[name]
        native["metagen"] += 1
        native["updated"] = self.p._clock.epoch_ms
        return self.props(bucket, key, obj)

    def list(self, bucket, params, ctx, op):
        """One page of names in order. Why a walk from a bisect: a page costs its entries, not the bucket."""
        prefix, delimiter = params.get("Prefix") or "", params.get("Delimiter")
        limit = min(params.get("MaxKeys") or _MAX_LIST, _MAX_LIST)
        start, end = params.get("StartOffset") or "", params.get("EndOffset")
        glob = None if params.get("Glob") is None else _glob(params["Glob"])
        keys = bucket.keys
        if params.get("SoftDeleted"):
            keys = sorted(k for b, k in self.deleted if b == bucket.name and self.kept(bucket, k))
        i = bisect_left(keys, max(prefix, start, params.get("Token") or ""))
        items, prefixes, count, more = [], [], 0, ""
        while i < len(keys) and keys[i].startswith(prefix) and (end is None or keys[i] < end):
            name = keys[i]
            if count >= limit:
                more = name
                break
            cut = name.find(delimiter, len(prefix)) if delimiter else -1
            if cut >= 0:
                group = name[:cut + len(delimiter)]
                prefixes.append(group)
                count += 1
                if params.get("TrailingDelimiter") and group in bucket.objects:
                    items.append(self.props(bucket, group, bucket.objects[group]))
                i = _after(keys, group, i)
                continue
            i += 1
            if glob is not None and not glob.fullmatch(name):
                continue
            if params.get("SoftDeleted"):
                held = [self.props(bucket, name, o, at) for o, at in self.kept(bucket, name).values()]
                items.extend(held)
                count += len(held)
            else:
                items.append(self.props(bucket, name, bucket.objects[name]))
                count += 1
        self.p._stats["lists"] += 1
        self.p._stats["keys_listed"] += count
        ctx.detail = {"bucket": bucket.name, "prefix": prefix, "returned": count, "truncated": bool(more)}
        return {"items": items, "prefixes": prefixes, "next": more}

    def compose(self, bucket, params, ctx, op):
        """One object made of others of the same bucket, on the server."""
        key, sources = params["Key"], params["Sources"]
        ctx.detail = {"bucket": bucket.name, "key": key, "sources": len(sources)}
        if not 1 <= len(sources) <= _COMPOSE_MAX:
            raise self.fail(op, "BadRequest", f"The number of source components provided ({len(sources)}) exceeds the "
                                              f"maximum ({_COMPOSE_MAX})", 400)
        matches = params.get("SourceMatch") or [None] * len(sources)
        found = []
        for (name, generation), wanted in zip(sources, matches):
            obj = self.find(bucket, {"Key": name, "Generation": generation}, op, soft=False)
            if wanted is not None and self.info(obj)["gen"] != wanted:
                raise self.fail(op, "ConditionNotMet", "At least one of the pre-conditions you specified did not "
                                                       "hold.", 412)
            found.append((name, obj))
        self.check(bucket.objects.get(key), params.get("Cond"), op, write=True)
        parts = sum(self.info(obj).get("components") or 1 for _, obj in found)
        body = b"".join(obj.body for _, obj in found)
        obj = self.save(bucket, key, body, params["ContentType"], params.get("Metadata"),
                        {**(params.get("Settings") or {}), "components": parts}, op)
        self.p._stats["bytes_written"] += len(body)
        if params.get("DeleteSources"):
            for name, source in found:
                if name != key and name in bucket.objects:
                    self.bury(bucket, name, source)
                    self.p._remove(bucket, name)
                    self.p._expiry.remove((bucket.name, name))
        return self.props(bucket, key, obj)

    def _copied(self, bucket, key, source, params, op):
        """Write `source`'s bytes and properties (or the given ones) under `key`."""
        native = self.info(source)
        settings = {n: native.get(n) for n in _SETTINGS if not n.endswith("_hold")}
        settings.update(params.get("Settings") or {})
        metadata = source.metadata if params.get("Metadata") is None else params["Metadata"]
        obj = self.save(bucket, key, source.body, params.get("ContentType") or source.content_type, metadata, settings,
                        op)
        return self.props(bucket, key, obj)

    def rewrite(self, bucket, params, ctx, op):
        """Copy inside one storage part. Why done in one call: a rewrite in one location finishes at once."""
        key, source_bucket = params["Key"], self.p.buckets[params["SourceBucket"]]
        ctx.detail = {"bucket": bucket.name, "key": key, "from": f"{source_bucket.name}/{params['SourceKey']}"}
        source = self.find(source_bucket, {"Key": params["SourceKey"],
                                           "Generation": params.get("SourceGeneration")}, op, soft=False)
        self.check(source, params.get("SourceCond"), op, write=False, prefix="if_source_")
        self.check(bucket.objects.get(key), params.get("Cond"), op, write=True)
        return self._copied(bucket, key, source, params, op)

    def move(self, bucket, params, ctx, op):
        """Rename inside one bucket, atomically; the source is not kept for soft delete."""
        key, new = params["Key"], params["NewKey"]
        ctx.detail = {"bucket": bucket.name, "key": new, "from": key}
        source = self.find(bucket, {"Key": key}, op, soft=False)
        if key == new:
            raise self.fail(op, "BadRequest", "Source and destination object names must be different.", 400)
        self.check(source, params.get("SourceCond"), op, write=True, prefix="if_source_")
        self.check(bucket.objects.get(new), params.get("Cond"), op, write=True)
        self.held(source, op)
        out = self._copied(bucket, new, source, {}, op)
        self.p._remove(bucket, key)
        self.p._expiry.remove((bucket.name, key))
        return out

    def restore(self, bucket, params, ctx, op):
        """A soft-deleted generation made live again, as a new generation."""
        key = params["Key"]
        ctx.detail = {"bucket": bucket.name, "key": key}
        entry = self.kept(bucket, key).get(params.get("Generation"))
        if entry is None:
            raise self.missing(op, bucket, key)
        self.check(bucket.objects.get(key), params.get("Cond"), op, write=True)
        return self._copied(bucket, key, entry[0], {}, op)

    # Why: code asks whether a bucket exists or when it was made
    def bucket(self, bucket, params, ctx, op):
        ctx.detail = {"bucket": bucket.name}
        clock = self.p._clock
        return {"name": bucket.name, "time_created": self.p._modified(clock.epoch_ms - clock.now_ms)}

    # Why: the bucket names, for list_buckets and account-wide facts
    def account(self, bucket, params, ctx, op):
        ctx.detail = {"account": self.p.name}
        return {"buckets": list(self.p.buckets)}

    def batch(self, bucket, params, ctx, op):
        """Several metadata requests in one round trip; each succeeds or fails on its own."""
        ops = {"delete": self.delete, "patch": self.patch, "head": self.head}
        results = []
        for name, one in params["Ops"]:
            try:
                results.append((ops[name](self.p.buckets[one["Bucket"]], one, ctx, op), None))
            except ClientError as err:
                results.append((None, err))
        ctx.detail = {"operations": len(results), "failed": sum(err is not None for _, err in results)}
        ctx.units = len(results)
        return results


def _after(keys, prefix, at):
    """The index after every key under `prefix`. Why a bisect: a folder of thousands is one listed entry."""
    top = prefix[:-1] + chr(min(ord(prefix[-1]) + 1, 0x10FFFF))
    return max(at + 1, bisect_left(keys, top, at))


def _glob(pattern):
    """match_glob as a regular expression: `**` crosses folders, `*` and `?` do not, `{a,b}` is a choice."""
    out, i, depth = "", 0, 0
    while i < len(pattern):
        c = pattern[i]
        if pattern.startswith("**", i):
            out, i = out + ".*", i + 2
            continue
        if c == "*":
            out += "[^/]*"
        elif c == "?":
            out += "[^/]"
        elif c == "[" and "]" in pattern[i + 2:]:
            end = pattern.index("]", i + 2)
            body = pattern[i + 1:end].replace("\\", "\\\\")
            out += "[" + ("^" + body[1:] if body.startswith("!") else body) + "]"
            i = end
        elif c == "{":
            out, depth = out + "(?:", depth + 1
        elif c == "}" and depth:
            out, depth = out + ")", depth - 1
        elif c == "," and depth:
            out += "|"
        else:
            out += re.escape(c)
        i += 1
    return re.compile(out + ")" * depth, re.S)
