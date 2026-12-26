"""The object store's state that only a cloud library can reach: leases, block, append and page blobs, per-write
ETags, tags, snapshots and server-side copy (23-LLD-JUDGE-PLAN.md section 13).

Why apart from blob.py and loaded on the first such call: the generic S3 client has none of this, and a design without
a provider library must build and run exactly as before. Lease and snapshot rules and the error codes and statuses
follow "Lease Blob", "Snapshot Blob" and "Blob service error codes" on
learn.microsoft.com/rest/api/storageservices, read 2026-12-23 (BlobIsSealed is not on that page).

Every operation is one S3-like call for the meter: its label starts with Get/Head/List when it only reads.
"""

import re
from bisect import bisect_left

# Why 512: a page blob is read and written in pages of this size.
_PAGE = 512
# Why 4 MiB, 50,000 and 100 MiB: the service's limits for one appended block, blocks per blob and one staged block.
_MAX_APPEND, _MAX_BLOCKS, _MAX_BLOCK = 4 << 20, 50_000, 100 << 20
# Why 5000: List Blobs returns at most this many names a page.
_MAX_LIST = 5000
# Why this grammar: blob index tags are compared as strings with these operators, joined by AND.
_TAG_TEST = re.compile(r"""\s*(?:"([^"]+)"|(@container)|([A-Za-z0-9_]+))\s*(=|<>|>=|<=|>|<)\s*'([^']*)'\s*(AND\s+)?""", re.I)
_TAG_OPS = {"=": str.__eq__, "<>": str.__ne__, ">": str.__gt__, ">=": str.__ge__, "<": str.__lt__, "<=": str.__le__}


class BlobNative:
    """Per part: the extra state, and the handlers added to the part's operation table."""

    # Why the part itself: writes go through its one `_save`, so ETag, expiry and counters are the generic ones
    def __init__(self, part):
        self.p = part
        self.revs = 0        # write counter: a blob's Azure ETag changes on every write, its content or not
        self.staged = {}     # (container, blob) -> {block id: bytes}, uncommitted blocks
        self.snapshots = {}  # (container, blob) -> {snapshot id: StoredObject}
        self.leases = {}     # (container, blob or None for the container) -> [id, seconds, ends ms, broken at ms]

    # Why the labels: the meter reads "Get/Head/List..." as a read, and the trace shows what the service calls it
    def table(self):
        ops = {"put": (self.put, True, "PutObject"), "get": (self.get, False, "GetObject"),
               "query": (self.get, False, "GetBlobQuery"), "head": (self.head, False, "HeadObject"),
               "delete": (self.delete, True, "DeleteObject"), "list": (self.list, False, "ListObjectsV2"),
               "stage": (self.stage, True, "PutBlock"), "commit": (self.commit, True, "PutBlockList"),
               "blocks": (self.blocks, False, "GetBlockList"), "append": (self.append, True, "AppendBlock"),
               "seal": (self.seal, True, "SealBlob"), "page": (self.page, True, "PutPage"),
               "ranges": (self.ranges, False, "GetPageRanges"), "resize": (self.resize, True, "SetBlobProperties"),
               "update": (self.update, True, "SetBlobMetadata"), "tags": (self.tags, False, "GetBlobTags"),
               "find": (self.find, False, "ListBlobsByTags"), "snapshot": (self.snapshot, True, "SnapshotBlob"),
               "copy": (self.copy, True, "CopyObject"), "lease": (self.lease, True, "LeaseBlob"),
               "container": (self.container, False, "GetContainerProperties"),
               "account": (self.account, False, "GetAccountInformation")}
        return {f"az.{name}": op for name, op in ops.items()}

    def forget(self, bucket, key):
        """A deleted or expired blob takes its lease and snapshots with it, so a new blob of the name starts clean."""
        self.leases.pop((bucket, key), None)
        self.snapshots.pop((bucket, key), None)

    def clear(self):
        """For the `flush` fault: nothing of a blob outlives its bytes."""
        self.staged.clear()
        self.snapshots.clear()
        self.leases.clear()

    # ---- errors and versions -------------------------------------------------------------------------------------
    def fail(self, op, code, message, status=412):
        if status == 412:
            self.p._stats["precondition_failed"] += 1
        return self.p._error(op, code, message, status)

    # Why: one 404 for every operation on a blob that is not there
    def missing(self, op):
        self.p._stats["not_found"] += 1
        return self.p._error(op, "BlobNotFound", "The specified blob does not exist.", 404)

    def info(self, obj):
        """What an object written by any client is as a blob. Why on first use: generic writes must stay untouched."""
        if obj.native is None:
            obj.native = {}
        if "rev" not in obj.native:
            self.revs += 1
            obj.native["rev"] = self.revs
        return obj.native

    def etag(self, obj):
        # Why this shape: the service's ETags look like "0x8DCxxxxxxxxxxxx", quotes included
        return '"0x%016X"' % (0x8DE000000000000 + self.info(obj)["rev"])

    def find_blob(self, bucket, params, op, key="Key"):
        """The blob, or the snapshot of it the request names."""
        name, snap = params[key], params.get("Snapshot")
        obj = bucket.objects.get(name) if snap is None else self.snapshots.get((bucket.name, name), {}).get(snap)
        if obj is None:
            raise self.missing(op)
        return obj

    # ---- leases and conditions ----------------------------------------------------------------------------------
    def lease_state(self, key):
        """available, leased, breaking, broken or expired: a lease ends by the clock, with nothing running it."""
        held = self.leases.get(key)
        if held is None:
            return "available"
        now = self.p._clock.epoch_ms
        if held[3] is not None:
            return "breaking" if now < held[3] else "broken"
        return "expired" if held[2] is not None and now >= held[2] else "leased"

    def check_lease(self, key, lease, write, op):
        """A leased blob is written only with its lease id; a read needs none but refuses a wrong one."""
        active = self.lease_state(key) in ("leased", "breaking")
        if active and lease is None:
            if write:
                raise self.fail(op, "LeaseIdMissing", "There is currently a lease on the blob and no lease ID was "
                                                      "specified in the request.")
        elif lease is not None:
            if not active:
                raise self.fail(op, "LeaseNotPresentWithBlobOperation", "There is currently no lease on the blob.")
            if lease != self.leases[key][0]:
                raise self.fail(op, "LeaseIdMismatchWithBlobOperation", "The lease ID specified did not match the "
                                                                        "lease ID for the blob.")

    def check(self, bucket, key, obj, cond, op, write=True):
        """Lease, then ETag, date and tag conditions, as the service orders them. Why here: one atomic call checks and
        writes, so of two racing writers with the same ETag exactly one wins."""
        cond = cond or {}
        if key is not None:
            self.check_lease((bucket.name, key), cond.get("lease"), write, op)

        # Why: the service gives one code for every condition that did not hold
        def unmet(status=412):
            return self.fail(op, "ConditionNotMet", "The condition specified using HTTP conditional header(s) is not "
                                                    "met.", status)

        if obj is None:
            if "if_match" in cond or "if_tags" in cond:
                raise unmet()
            return
        etag, modified = self.etag(obj), obj.modified_ms // 1000
        if "if_match" in cond and cond["if_match"] not in ("*", etag):
            raise unmet()
        if "if_unmodified_since" in cond and modified > cond["if_unmodified_since"]:
            raise unmet()
        if "if_tags" in cond and not _tags_match(obj.native.get("tags") or {}, cond["if_tags"], "", self, op):
            raise unmet()
        if cond.get("if_none_match") == "*" and write:
            raise self.fail(op, "BlobAlreadyExists", "The specified blob already exists.", 409)
        # Why 304 for a read: "not modified" is an answer to a cache, while a write is simply refused
        if cond.get("if_none_match") in ("*", etag) or \
                ("if_modified_since" in cond and modified <= cond["if_modified_since"]):
            raise unmet(412 if write else 304)

    # ---- writing ------------------------------------------------------------------------------------------------
    def save(self, bucket, key, body, content_type, metadata, native):
        """One write through the part's own `_save` (same ETag of the bytes, expiry and size counters), then what only
        a blob has."""
        obj = self.p._save(bucket, key, body, content_type, dict(metadata or {}))
        obj.native = {k: v for k, v in native.items() if k != "rev"}
        self.info(obj)
        # Why dropped: a lapsed lease ends for good at the next write
        if self.lease_state((bucket.name, key)) not in ("leased", "breaking"):
            self.leases.pop((bucket.name, key), None)
        return obj

    def written(self, obj, **more):
        """The reply of every write: the new ETag and time, which the next condition is made from."""
        return {"etag": self.etag(obj), "last_modified": obj.last_modified, **more}

    def change(self, bucket, key, obj, body=None, content_type=None, metadata=None, **native):
        """A write that keeps what it does not name (metadata, headers, appended and paged content)."""
        return self.save(bucket, key, obj.body if body is None else body,
                         content_type or obj.content_type, obj.metadata if metadata is None else metadata,
                         {**self.info(obj), **native})

    def writable(self, bucket, params, op, kind=None):
        """The existing blob a partial write targets, after its conditions and its type."""
        key = params["Key"]
        obj = bucket.objects.get(key)
        if obj is None:
            raise self.missing(op)
        self.check(bucket, key, obj, params.get("Cond"), op)
        if kind is not None and self.info(obj).get("type", "BlockBlob") != kind:
            raise self.fail(op, "InvalidBlobType", "The blob type is invalid for this operation.", 409)
        return obj

    # ---- operations ----------------------------------------------------------------------------------------------
    def put(self, bucket, params, ctx, op):
        """Put Blob for the three types; for an append blob that exists, `upload_blob` appends (the SDK does)."""
        key, body = params["Key"], params.get("Body", b"")
        old = bucket.objects.get(key)
        kind = params.get("Type", "BlockBlob")
        ctx.detail = {"bucket": bucket.name, "key": key, "size": len(body), "conditional": "Cond" in params}
        self.check(bucket, key, old, params.get("Cond"), op)
        if old is not None and self.info(old).get("type", "BlockBlob") != kind:
            raise self.fail(op, "InvalidBlobType", "The blob type is invalid for this operation.", 409)
        if params.get("Append") and old is not None:
            return self._append(bucket, key, old, body, params, op)
        self._tag_count(params.get("Tags"), op)
        native = {"type": kind, "settings": params.get("Settings") or {}, "tags": params.get("Tags") or {},
                  "tier": params.get("Tier")}
        if kind == "PageBlob":
            size = params.get("Size", len(body))
            if size % _PAGE:
                raise self.fail(op, "InvalidHeaderValue", "A page blob's size must be a multiple of 512 bytes.", 400)
            native["sequence"] = params.get("Sequence") or 0
            native["pages"] = [(0, len(body))] if body else []
            body = body.ljust(size, b"\0")
        self.staged.pop((bucket.name, key), None)
        obj = self.save(bucket, key, body, params.get("ContentType"), params.get("Metadata"), native)
        self.p._stats["bytes_written"] += len(body)
        return self.written(obj, content_md5=None, request_server_encrypted=True)

    # Why: "Manage blob index tags": at most 10 on a blob
    def _tag_count(self, tags, op):
        if tags and len(tags) > 10:
            raise self.fail(op, "TagsTooLarge", "The tags specified exceed the maximum permitted number of tags.", 400)

    def props(self, name, obj, container, snapshot=None):
        """Everything a properties or listing answer is made from."""
        native = self.info(obj)
        state = "available" if snapshot else self.lease_state((container, name))
        held = self.leases.get((container, name))
        return {"name": name, "container": container, "snapshot": snapshot, "etag": self.etag(obj),
                "last_modified": obj.last_modified, "size": len(obj.body), "content_type": obj.content_type,
                "metadata": dict(obj.metadata), "settings": dict(native.get("settings") or {}),
                "type": native.get("type", "BlockBlob"), "tags": dict(native.get("tags") or {}),
                "tier": native.get("tier"), "archive_status": native.get("archive_status"), "sequence": native.get("sequence"), "sealed": native.get("sealed"),
                "appends": native.get("appends"), "copy": dict(native.get("copy") or {}),
                "lease": (state, None if held is None or state != "leased" else
                          "infinite" if held[1] < 0 else "fixed")}

    def get(self, bucket, params, ctx, op):
        """Get Blob, whole or a range."""
        key = params["Key"]
        ctx.detail = {"bucket": bucket.name, "key": key, "found": key in bucket.objects}
        obj = self.find_blob(bucket, params, op)
        self.check(bucket, key, obj, params.get("Cond"), op, write=False)
        if self.info(obj).get("tier") == "Archive":
            raise self.fail(op, "BlobArchived", "This operation is not permitted on an archived blob.", 409)
        start, length = params.get("Offset"), params.get("Length")
        body = obj.body
        if start is not None:
            if start >= len(body) and body:
                raise self.fail(op, "InvalidRange", "The range specified is invalid for the current size of the "
                                                    "resource.", 416)
            body = body[start:None if length is None else start + length]
        self.p._stats["bytes_read"] += len(body)
        return {"Body": body, **self.props(key, obj, bucket.name, params.get("Snapshot"))}

    def head(self, bucket, params, ctx, op):
        """Get Blob Properties."""
        key = params["Key"]
        ctx.detail = {"bucket": bucket.name, "key": key, "found": key in bucket.objects}
        obj = self.find_blob(bucket, params, op)
        self.check(bucket, key, obj, params.get("Cond"), op, write=False)
        return self.props(key, obj, bucket.name, params.get("Snapshot"))

    def delete(self, bucket, params, ctx, op):
        """Delete Blob: unlike S3 a missing blob is an error, and snapshots must be named."""
        key, snap, how = params["Key"], params.get("Snapshot"), params.get("DeleteSnapshots")
        ctx.detail = {"bucket": bucket.name, "key": key, "existed": key in bucket.objects}
        snaps = self.snapshots.get((bucket.name, key), {})
        if snap is not None:
            if snaps.pop(snap, None) is None:
                raise self.missing(op)
            return {}
        obj = bucket.objects.get(key)
        if obj is None:
            raise self.missing(op)
        self.check(bucket, key, obj, params.get("Cond"), op)
        if how == "only":
            snaps.clear()
            return {}
        if snaps and how != "include":
            raise self.fail(op, "SnapshotsPresent", "This operation is not permitted while the blob has snapshots.", 409)
        self.p._remove(bucket, key)
        self.p._expiry.remove((bucket.name, key))
        return {}

    def list(self, bucket, params, ctx, op):
        """List Blobs: flat, or by delimiter into names and prefixes. Why a walk from a bisect: one page costs its
        entries, not the container."""
        prefix, delimiter = params.get("Prefix", ""), params.get("Delimiter")
        limit = min(params.get("MaxKeys") or _MAX_LIST, _MAX_LIST)
        keys, token, end = bucket.keys, params.get("ContinuationToken"), params.get("EndBefore")
        i = bisect_left(keys, max(prefix, params.get("StartFrom") or "", token or ""))
        out, more = [], None
        while i < len(keys) and keys[i].startswith(prefix) and (end is None or keys[i] < end):
            name = keys[i]
            if len(out) >= limit:
                more = name
                break
            cut = name.find(delimiter, len(prefix)) if delimiter else -1
            if cut >= 0:
                group = name[:cut + len(delimiter)]
                out.append({"prefix": group})
                i = _after(keys, group, i)
                continue
            if params.get("Snapshots"):
                out.extend(self.props(name, o, bucket.name, s)
                           for s, o in self.snapshots.get((bucket.name, name), {}).items())
            out.append(self.props(name, bucket.objects[name], bucket.name))
            i += 1
        self.p._stats["lists"] += 1
        self.p._stats["keys_listed"] += len(out)
        ctx.detail = {"bucket": bucket.name, "prefix": prefix, "returned": len(out), "truncated": more is not None}
        return {"items": out, "next": more}

    def stage(self, bucket, params, ctx, op):
        """Put Block: kept apart from the blob until a block list names it."""
        key, block, data = params["Key"], params["BlockId"], params["Body"]
        ctx.detail = {"bucket": bucket.name, "key": key, "size": len(data)}
        self.check(bucket, key, bucket.objects.get(key), params.get("Cond"), op)
        held = self.staged.setdefault((bucket.name, key), {})
        if len(block) > 64:
            raise self.fail(op, "OutOfRangeInput", "One of the request inputs is out of range: a block id is at most "
                                                   "64 bytes.", 400)
        if len(data) > _MAX_BLOCK or (held and len(block) != len(next(iter(held)))):
            raise self.fail(op, "InvalidBlobOrBlock", "The specified blob or block content is invalid (block ids of "
                                                      "one blob have one length).", 400)
        held[block] = data
        self.p._stats["bytes_written"] += len(data)
        return {"content_md5": None, "request_server_encrypted": True}

    def _committed(self, obj):
        """{block id: bytes} of the committed blob. Why sliced from the body: the bytes are kept once."""
        out, at = {}, 0
        for block, size in (self.info(obj).get("blocks") or ()) if obj is not None else ():
            out[block] = obj.body[at:at + size]
            at += size
        return out

    def commit(self, bucket, params, ctx, op):
        """Put Block List: the blob becomes the named blocks in order."""
        key = params["Key"]
        old = bucket.objects.get(key)
        ctx.detail = {"bucket": bucket.name, "key": key, "blocks": len(params["Blocks"])}
        self.check(bucket, key, old, params.get("Cond"), op)
        fresh, kept = self.staged.get((bucket.name, key), {}), self._committed(old)
        chosen = []
        for block, state in params["Blocks"]:
            sources = (kept,) if state == "Committed" else (fresh,) if state == "Uncommitted" else (fresh, kept)
            data = next((s[block] for s in sources if block in s), None)
            if data is None:
                raise self.fail(op, "InvalidBlockList", "The specified block list is invalid.", 400)
            chosen.append((block, data))
        if len(chosen) > _MAX_BLOCKS:
            raise self.fail(op, "BlockListTooLong", "The block list may not contain more than 50,000 blocks.", 400)
        native = {"type": "BlockBlob", "settings": params.get("Settings") or {}, "tags": params.get("Tags") or {},
                  "tier": params.get("Tier"), "blocks": [(b, len(d)) for b, d in chosen]}
        obj = self.save(bucket, key, b"".join(d for _, d in chosen), params.get("ContentType"),
                        params.get("Metadata"), native)
        self.staged.pop((bucket.name, key), None)
        return self.written(obj, content_md5=None, request_server_encrypted=True)

    def blocks(self, bucket, params, ctx, op):
        """Get Block List."""
        key, which = params["Key"], params.get("Which", "committed")
        ctx.detail = {"bucket": bucket.name, "key": key}
        obj = bucket.objects.get(key)
        staged = self.staged.get((bucket.name, key), {})
        if obj is None and not staged:
            raise self.missing(op)
        self.check(bucket, key, obj, params.get("Cond"), op, write=False)
        done = [] if which == "uncommitted" or obj is None else list(self.info(obj).get("blocks") or ())
        waiting = [] if which == "committed" else [(b, len(d)) for b, d in staged.items()]
        return {"committed": done, "uncommitted": waiting}

    def _append(self, bucket, key, obj, data, params, op):
        """One block at the end, with the position and size conditions writers race with."""
        native = self.info(obj)
        if native.get("sealed"):
            raise self.fail(op, "BlobIsSealed", "The specified blob is sealed and cannot be changed.", 409)
        if params.get("AppendPosition") is not None and params["AppendPosition"] != len(obj.body):
            raise self.fail(op, "AppendPositionConditionNotMet", "The append position condition specified was not met.")
        if params.get("MaxSize") is not None and len(obj.body) + len(data) > params["MaxSize"]:
            raise self.fail(op, "MaxBlobSizeConditionNotMet", "The max blob size condition specified was not met.")
        count = native.get("appends", 0)
        if len(data) > _MAX_APPEND:
            raise self.fail(op, "RequestBodyTooLarge", "The request body is too large.", 413)
        if count >= _MAX_BLOCKS:
            raise self.fail(op, "BlockCountExceedsLimit", "The committed block count cannot exceed 50,000.", 409)
        new = self.change(bucket, key, obj, body=obj.body + data, appends=count + 1)
        self.p._stats["bytes_written"] += len(data)
        return self.written(new, blob_append_offset=str(len(obj.body)), blob_committed_block_count=count + 1)

    def append(self, bucket, params, ctx, op):
        """Append Block."""
        ctx.detail = {"bucket": bucket.name, "key": params["Key"], "size": len(params["Body"])}
        obj = self.writable(bucket, params, op, "AppendBlob")
        return self._append(bucket, params["Key"], obj, params["Body"], params, op)

    def seal(self, bucket, params, ctx, op):
        """Append Blob Seal: no more appends."""
        obj = self.writable(bucket, params, op, "AppendBlob")
        if params.get("AppendPosition") is not None and params["AppendPosition"] != len(obj.body):
            raise self.fail(op, "AppendPositionConditionNotMet", "The append position condition specified was not met.")
        new = self.change(bucket, params["Key"], obj, sealed=True)
        return self.written(new, blob_sealed=True)

    def page(self, bucket, params, ctx, op):
        """Put Page: write 512-byte pages, or clear them when there is no body."""
        start, length, data = params["Offset"], params["Length"], params.get("Body")
        ctx.detail = {"bucket": bucket.name, "key": params["Key"], "size": length}
        obj = self.writable(bucket, params, op, "PageBlob")
        number = self.info(obj)["sequence"]
        for name, holds in (("lte", number.__le__), ("lt", number.__lt__), ("eq", number.__eq__)):
            limit = params.get(f"Sequence_{name}")
            if limit is not None and not holds(limit):
                raise self.fail(op, "SequenceNumberConditionNotMet", "The sequence number condition specified was "
                                                                     "not met.")
        if start % _PAGE or length % _PAGE or length <= 0 or (data is not None and len(data) != length):
            raise self.fail(op, "InvalidPageRange", "The page range specified is invalid (512-byte pages).", 416)
        if start + length > len(obj.body):
            raise self.fail(op, "InvalidPageRange", "The page range is past the end of the blob.", 416)
        end = start + length
        body = obj.body[:start] + (data if data is not None else b"\0" * length) + obj.body[end:]
        pages = _cut(self.info(obj)["pages"], start, end)
        if data is not None:
            pages = _join(pages + [(start, end)])
            self.p._stats["bytes_written"] += length
        new = self.change(bucket, params["Key"], obj, body=body, pages=pages)
        return self.written(new, blob_sequence_number=number)

    def ranges(self, bucket, params, ctx, op):
        """Get Page Ranges, or what changed and what was cleared since a snapshot."""
        key = params["Key"]
        ctx.detail = {"bucket": bucket.name, "key": key}
        obj = self.find_blob(bucket, params, op)
        self.check(bucket, key, obj, params.get("Cond"), op, write=False)
        start = params.get("Offset") or 0
        end = len(obj.body) if params.get("Length") is None else start + params["Length"]
        written = _clip(self.info(obj).get("pages") or [], start, end)
        cleared = []
        if params.get("Previous") is not None:
            old = self.snapshots.get((bucket.name, key), {}).get(params["Previous"])
            if old is None:
                raise self.missing(op)
            before = _clip(old.native.get("pages") or [], start, end)
            cleared = before
            for a, b in written:
                cleared = _cut(cleared, a, b)
            written = _join([(i, i + _PAGE) for a, b in written for i in range(a, b, _PAGE)
                             if old.body[i:i + _PAGE] != obj.body[i:i + _PAGE] or not _covers(before, i)])
        return {"ranges": written, "cleared": cleared}

    def resize(self, bucket, params, ctx, op):
        """Set a page blob's size."""
        size = params["Size"]
        ctx.detail = {"bucket": bucket.name, "key": params["Key"], "size": size}
        obj = self.writable(bucket, params, op, "PageBlob")
        if size % _PAGE:
            raise self.fail(op, "InvalidHeaderValue", "A page blob's size must be a multiple of 512 bytes.", 400)
        new = self.change(bucket, params["Key"], obj, body=obj.body[:size].ljust(size, b"\0"),
                          pages=_clip(self.info(obj)["pages"], 0, size))
        return self.written(new, blob_sequence_number=new.native["sequence"])

    def update(self, bucket, params, ctx, op):
        """Set Blob Metadata, Properties (HTTP headers), Tier or Tags. Why only the first two make a new version: the
        service leaves ETag and Last-Modified alone for a tier or a tag."""
        key = params["Key"]
        ctx.detail = {"bucket": bucket.name, "key": key}
        obj = self.writable(bucket, params, op)
        if "Metadata" in params or "Settings" in params:
            extra = {} if "Settings" not in params else {"settings": params["Settings"]}
            obj = self.change(bucket, key, obj, content_type=params.get("ContentType"),
                              metadata=params.get("Metadata"), **extra)
        self._tag_count(params.get("Tags"), op)
        if "Tier" in params:
            # Why it stays archived: rehydration takes hours; until then the blob cannot be read
            if obj.native and obj.native.get("tier") == "Archive" and params["Tier"] != "Archive":
                obj.native["archive_status"] = f"rehydrate-pending-to-{params['Tier'].lower()}"
            else:
                obj.native["tier"] = params["Tier"]
        if "Tags" in params:
            obj.native["tags"] = params["Tags"]
        return self.written(obj)

    def tags(self, bucket, params, ctx, op):
        """Get Blob Tags."""
        ctx.detail = {"bucket": bucket.name, "key": params["Key"]}
        obj = self.find_blob(bucket, params, op)
        self.check(bucket, params["Key"], obj, params.get("Cond"), op, write=False)
        return {"tags": dict(self.info(obj).get("tags") or {})}

    def find(self, bucket, params, ctx, op):
        """Find Blobs by Tags, in one container or in all of this part's."""
        where = params["Where"]
        found = []
        for b in ([bucket] if bucket is not None else self.p.buckets.values()):
            for name in b.keys:
                tags = (b.objects[name].native or {}).get("tags") or {}
                if _tags_match(tags, where, b.name, self, op) and tags:
                    found.append((b.name, name, dict(tags)))
        ctx.detail = {"returned": len(found)}
        return {"items": found}

    def snapshot(self, bucket, params, ctx, op):
        """Snapshot Blob: a read-only copy named by the moment it was taken."""
        key = params["Key"]
        ctx.detail = {"bucket": bucket.name, "key": key}
        obj = bucket.objects.get(key)
        if obj is None:
            raise self.missing(op)
        # Why the lease apart and read-like: Snapshot Blob needs no lease id on a leased blob, only a right one if given
        cond = params.get("Cond") or {}
        self.check_lease((bucket.name, key), cond.get("lease"), False, op)
        self.check(bucket, None, obj, cond, op)
        kept = type(obj)(obj.body, obj.etag, obj.content_type,
                         dict(obj.metadata) if params.get("Metadata") is None else params["Metadata"],
                         obj.modified_ms, obj.last_modified)
        kept.native = dict(self.info(obj))
        self.revs += 1
        # Why the counter in the fraction: two snapshots in one millisecond need two names
        stamp = obj.last_modified.strftime("%Y-%m-%dT%H:%M:%S") + ".%07dZ" % self.revs
        self.snapshots.setdefault((bucket.name, key), {})[stamp] = kept
        return {"snapshot": stamp, "etag": self.etag(obj), "last_modified": obj.last_modified}

    def copy(self, bucket, params, ctx, op):
        """Copy Blob inside one account. Why done at once: copies within an account finish in the same request."""
        key = params["Key"]
        source_bucket = self.p.buckets[params["SourceBucket"]]
        snap = params.get("SourceSnapshot")
        source = source_bucket.objects.get(params["SourceKey"]) if snap is None else \
            self.snapshots.get((source_bucket.name, params["SourceKey"]), {}).get(snap)
        ctx.detail = {"bucket": bucket.name, "key": key, "from": f"{source_bucket.name}/{params['SourceKey']}"}
        if source is None:
            raise self.fail(op, "CannotVerifyCopySource", "The specified blob does not exist.", 404)
        self.check(source_bucket, None, source, params.get("SourceCond"), op, write=False)
        old = bucket.objects.get(key)
        self.check(bucket, key, old, params.get("Cond"), op)
        native = dict(self.info(source))
        native["tags"] = params.get("Tags") or {}
        native["copy"] = {"id": f"copy-{self.revs}", "source": params["Url"], "status": "success",
                          "progress": f"{len(source.body)}/{len(source.body)}"}
        if params.get("Tier") is not None:
            native["tier"] = params["Tier"]
        content_type, metadata = source.content_type, params.get("Metadata") or source.metadata
        if not params.get("SourceProperties", True):
            # Why: asked not to take the source's metadata and HTTP headers, so the blob gets only what was given
            content_type, metadata, native["settings"] = "application/octet-stream", params.get("Metadata"), {}
        obj = self.save(bucket, key, source.body, content_type, metadata, native)
        self.p._stats["bytes_written"] += len(source.body)
        return self.written(obj, copy_id=native["copy"]["id"], copy_status="success")

    def lease(self, bucket, params, ctx, op):
        """Lease Blob or Container: acquire, renew, release, change, break."""
        name, action, given = params.get("Key"), params["Action"], params.get("LeaseId")
        key = (bucket.name, name)
        ctx.detail = {"bucket": bucket.name, "key": name, "action": action}
        obj = None
        if name is not None:
            obj = bucket.objects.get(name)
            if obj is None:
                raise self.missing(op)
            self.check(bucket, None, obj, params.get("Cond"), op)
        held, state = self.leases.get(key), self.lease_state(key)
        now = self.p._clock.epoch_ms
        left = 0

        # Why: lease actions answer 409 when the lease is not the caller's
        def conflict(code, message):
            return self.p._error(op, code, message, 409)

        if action == "acquire":
            seconds = params["Duration"]
            if seconds != -1 and not 15 <= seconds <= 60:
                raise self.p._error(op, "InvalidHeaderValue", "A lease lasts 15 to 60 seconds, or -1 for no end.", 400)
            if state in ("leased", "breaking") and (state == "breaking" or held[0] != given):
                raise conflict("LeaseAlreadyPresent", "There is already a lease present.")
            self.leases[key] = [given, seconds, None if seconds < 0 else now + seconds * 1000, None]
        elif held is None:
            raise conflict("LeaseNotPresentWithLeaseOperation", "There is currently no lease on the blob.")
        elif action == "break":
            period = params.get("Period")
            if held[3] is not None:
                left = max(0, held[3] - now) // 1000
            else:
                remaining = None if held[2] is None else max(0, held[2] - now) // 1000
                left = (remaining or 0) if period is None else period if remaining is None else min(period, remaining)
                held[3] = now + left * 1000
        elif action == "change":
            if state != "leased":
                raise conflict("LeaseNotPresentWithLeaseOperation", "There is currently no lease on the blob.")
            if held[0] not in (given, params["Proposed"]):
                raise conflict("LeaseIdMismatchWithLeaseOperation", "The lease ID specified did not match.")
            held[0] = given = params["Proposed"]
        elif held[0] != given:
            raise conflict("LeaseIdMismatchWithLeaseOperation", "The lease ID specified did not match the lease ID "
                                                                "for the blob.")
        elif action == "release":
            del self.leases[key]
        elif held[3] is not None:
            raise conflict("LeaseIsBrokenAndCannotBeRenewed", "The lease has been broken and cannot be renewed.")
        else:
            held[2] = None if held[1] < 0 else now + held[1] * 1000
        out = {"lease_id": given, "time": left}
        if obj is not None:
            out.update(etag=self.etag(obj), last_modified=obj.last_modified)
        else:
            out.update(self.container_facts(bucket))
        return out

    def container_facts(self, bucket):
        """A container is never written from code, so its version is fixed for the whole test."""
        clock = self.p._clock
        return {"etag": '"0x8DE000000000000"', "last_modified": self.p._modified(clock.epoch_ms - clock.now_ms)}

    def container(self, bucket, params, ctx, op):
        """Get Container Properties."""
        ctx.detail = {"bucket": bucket.name}
        self.check_lease((bucket.name, None), params.get("LeaseId"), False, op)
        state = self.lease_state((bucket.name, None))
        return {"name": bucket.name, "lease": (state, None), **self.container_facts(bucket)}

    def account(self, bucket, params, ctx, op):
        """Get Account Information, the service's properties and statistics, a delegation key: fixed facts."""
        ctx.detail = {"account": self.p.name}
        return {"sku_name": "Standard_LRS", "account_kind": "StorageV2"}


def _tags_match(tags, where, container, native, op):
    """Whether tags satisfy a tag expression; a malformed one is the service's 400."""
    at, matched, text = 0, True, where.strip()
    while True:
        m = _TAG_TEST.match(text, at)
        if not m:
            raise native.p._error(op, "InvalidQueryParameterValue", f"Cannot parse the tag expression {where!r}.", 400)
        quoted, special, bare, verb, value, joined = m.groups()
        have = container if special else tags.get(quoted or bare)
        matched = matched and have is not None and _TAG_OPS[verb](have, value)
        at = m.end()
        if not joined:
            if at != len(text):
                raise native.p._error(op, "InvalidQueryParameterValue", f"Cannot parse the tag expression {where!r}.", 400)
            return matched


def _after(keys, prefix, at):
    """The index after every key under `prefix`. Why a bisect: a folder of thousands is one listed entry."""
    top = prefix[:-1] + chr(min(ord(prefix[-1]) + 1, 0x10FFFF))
    return max(at + 1, bisect_left(keys, top, at))


# Why interval lists: a page blob's written ranges, as Get Page Ranges answers them.
def _join(ranges):
    out = []
    for a, b in sorted(ranges):
        if out and a <= out[-1][1]:
            out[-1] = (out[-1][0], max(out[-1][1], b))
        else:
            out.append((a, b))
    return out


def _cut(ranges, start, end):
    """The ranges with [start, end) removed."""
    return [(x, y) for a, b in ranges for x, y in ((a, min(b, start)), (max(a, end), b)) if x < y]


# Why: a ranged request sees only the pages inside it
def _clip(ranges, start, end):
    return [(max(a, start), min(b, end)) for a, b in ranges if max(a, start) < min(b, end)]


# Why: a page that was not written before counts as changed even if it holds zeros
def _covers(ranges, at):
    return any(a <= at < b for a, b in ranges)
