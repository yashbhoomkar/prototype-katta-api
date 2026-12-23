"""The object storage's file, `<name>.yaml` (24-FORMATS.md section 6.5), and the bucket it describes.

Why its own file: reading and checking the file (every refusal at its line) happens once at load and has nothing to do
with serving requests; blob.py keeps the request path.
"""

import re

from .base import PartConfigError, config_line

# Why S3's own naming rule (3 to 63 lowercase letters, digits, dots and hyphens, a letter or digit at each end): a
# bucket the real service would refuse must be refused here, at load, with its line.
_BUCKET_NAME = re.compile(r"^[a-z0-9][a-z0-9.-]{1,61}[a-z0-9]$")
# Why: the fields 24 section 6.5 defines for a bucket; any other is a typo to report
_BUCKET_FIELDS = frozenset({"versioning", "lifecycle"})
# Why: the fields of one lifecycle rule (S3's Filter.Prefix and Expiration in days)
_RULE_FIELDS = frozenset({"prefix", "expire_after_days"})
# Why a day in milliseconds: lifecycle ages are whole days on the simulated clock
DAY_MS = 86_400_000


class Bucket:
    """One bucket: its lifecycle rules and its objects.

    Why a sorted key list beside the dict: list_objects_v2 returns keys in UTF-8 binary order from a prefix or a
    continuation token; a bisect into a sorted list makes a page O(log n + page) instead of a sort or a scan per call.
    """

    __slots__ = ("name", "rules", "objects", "keys", "bytes", "versioned", "object_lock")

    # Why the byte count is kept: the meter and the result screen read how much a bucket holds without a walk.
    def __init__(self, name, rules, versioned=False, object_lock=False):
        self.versioned, self.object_lock = versioned, object_lock
        self.name = name
        self.rules = rules        # [(prefix, days)] in file order
        self.objects = {}         # key -> StoredObject
        self.keys = []            # the same keys, sorted by their UTF-8 bytes (S3's order)
        self.bytes = 0

    def expiry_days(self, key):
        """Days after which `key` expires, or None. Why the smallest: S3 applies the earliest of overlapping rules."""
        best = None
        for prefix, days in self.rules:
            if key.startswith(prefix) and (best is None or days < best):
                best = days
        return best


def _rules(value, bname, lines, at):
    """The lifecycle rules of one bucket, each checked at its own line."""
    if value is None:
        return []
    if not isinstance(value, list):
        raise PartConfigError(f"bucket {bname!r}: lifecycle must be a list of rules", config_line(lines, *at))
    out = []
    for i, rule in enumerate(value):
        rp = at + (i,)
        if not isinstance(rule, dict):
            raise PartConfigError(f"bucket {bname!r}: each lifecycle rule is {{prefix, expire_after_days}}", config_line(lines, *rp))
        unknown = sorted(set(rule) - _RULE_FIELDS)
        if unknown:
            raise PartConfigError(f"bucket {bname!r}: unknown lifecycle field {unknown[0]!r}; known: "
                                  f"{', '.join(sorted(_RULE_FIELDS))}", config_line(lines, *rp, unknown[0]))
        prefix = rule.get("prefix", "")
        if not isinstance(prefix, str):
            raise PartConfigError(f"bucket {bname!r}: a lifecycle prefix must be text", config_line(lines, *rp, "prefix"))
        days = rule.get("expire_after_days")
        # Why a positive whole number: S3's Expiration takes whole days, at least one.
        if type(days) is not int or days < 1:
            raise PartConfigError(f"bucket {bname!r}: expire_after_days must be a whole number of days, at least 1",
                                  config_line(lines, *rp, "expire_after_days"))
        out.append((prefix, days))
    return out


def parse_buckets(config, lines, part_name, aws=False):
    """The buckets of `<name>.yaml`; with none declared, one bucket named after the part (24 section 6.5 default).

    `aws`: the design's code uses `katta.aws` and this is not another cloud's part, so versions and object lock, which
    only that library shows, can be turned on."""
    fields = _BUCKET_FIELDS | {"object_lock"} if aws else _BUCKET_FIELDS
    if config is None:
        # Why the part's name: the table's default is "one bucket", and the canvas name is the only name there is.
        return {part_name: Bucket(part_name, [])}
    if not isinstance(config, dict) or set(config) - {"buckets"}:
        extra = sorted(set(config) - {"buckets"}) if isinstance(config, dict) else None
        raise PartConfigError(f"unknown setting {extra[0]!r}; the object storage file holds `buckets:`" if extra
                              else "the object storage file must be a mapping with `buckets:`",
                              config_line(lines, *(extra[:1] if extra else [])))
    buckets = config.get("buckets")
    if buckets is None:
        return {part_name: Bucket(part_name, [])}
    if not isinstance(buckets, dict):
        raise PartConfigError("`buckets` must map bucket names to their settings", config_line(lines, "buckets"))
    out = {}
    for bname, b in buckets.items():
        at = ("buckets", bname)
        if not isinstance(bname, str) or not _BUCKET_NAME.match(bname) or ".." in bname:
            raise PartConfigError(f"bucket name {bname!r} must be 3 to 63 lowercase letters, digits, '.' or '-', "
                                  "starting and ending with a letter or digit", config_line(lines, *at))
        b = b if b is not None else {}
        if not isinstance(b, dict):
            raise PartConfigError(f"bucket {bname!r} must be a mapping (versioning, lifecycle)", config_line(lines, *at))
        unknown = sorted(set(b) - fields)
        if unknown:
            raise PartConfigError(f"bucket {bname!r}: unknown field {unknown[0]!r}; known: {', '.join(sorted(fields))}",
                                  config_line(lines, *at, unknown[0]))
        versioning = b.get("versioning", False)
        if type(versioning) is not bool:
            raise PartConfigError(f"bucket {bname!r}: versioning must be true or false", config_line(lines, *at, "versioning"))
        lock = b.get("object_lock", False)
        if type(lock) is not bool:
            raise PartConfigError(f"bucket {bname!r}: object_lock must be true or false",
                                  config_line(lines, *at, "object_lock"))
        # Why lock turns versioning on: S3 allows Object Lock only on a versioned bucket
        if versioning or lock:
            if aws:
                out[bname] = Bucket(bname, _rules(b.get("lifecycle"), bname, lines, at + ("lifecycle",)), True, lock)
                continue
            # Why refused (not ignored): 24 section 6.2 leaves versioning out of the first build; silently keeping one
            # version would teach the reader that an overwrite can be undone when here it cannot.
            raise PartConfigError(f"bucket {bname!r}: versioning is not available yet in the simulated object storage; "
                                  "set versioning: false", config_line(lines, *at, "versioning"))
        out[bname] = Bucket(bname, _rules(b.get("lifecycle"), bname, lines, at + ("lifecycle",)))
    return out
