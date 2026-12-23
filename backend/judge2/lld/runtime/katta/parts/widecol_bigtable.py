"""The wide-column part's operations of Google Cloud Bigtable: rows by key, columns in families, cells with versions,
garbage collection, filters and the single-row writes (23-LLD-JUDGE-PLAN.md section 13).

Why apart from widecol.py and loaded on the first such call: the CQL client has none of this, and a design without a
cloud library must run exactly as before. A table is declared in the part's .cql file: its one key column is the row
key, its other columns are the column families, and `WITH families = 'stats:maxversions=1,log:maxage=7d'` gives their
garbage collection rules in the cbt tool's syntax. A table's rows are either Bigtable's or CQL's, never both.

Garbage collection is lazy, as in the service: a cell that a rule allows to go may still be read for up to a week
(cloud.google.com/bigtable/docs/garbage-collection), so code must filter for the versions it wants. Here it goes when
that week has passed.

Cost, by the part's own rules: one request is one operation; a request with many rows weighs one per row.
"""

import re
import struct
from bisect import bisect_left, bisect_right, insort

from ..errors import ClientError, ReadTimeout, WriteTimeout, NoHostAvailable

_WEEK_US = 7 * 24 * 3600 * 1_000_000
# Why: the service's limits (cloud.google.com/bigtable/quotas): row key 4 KB, a cell 100 MB, a request's mutations
_MAX_KEY, _MAX_VALUE, _MAX_MUTATIONS = 4096, 100 * 1024 * 1024, 100_000
_UNITS_US = {"us": 1, "ms": 1000, "s": 1_000_000, "m": 60_000_000, "h": 3_600_000_000, "d": 86_400_000_000}
_I64 = struct.Struct(">q")


def _fail(status, code, message):
    """The service's refusal in the shape every part raises; cloud/gcp/errors.py turns it into api_core's."""
    return ClientError({"Error": {"Code": code, "Message": message},
                        "ResponseMetadata": {"HTTPStatusCode": status}}, "Bigtable")


# Why: a request the service would reject
def _bad(message):
    return _fail(400, "InvalidArgument", message)


def parse_rule(text):
    """A cbt garbage collection policy ("maxage=7d||maxversions=5", "maxage=1d && maxversions=2") as a tree."""
    for mark, how in (("||", "any"), ("&&", "all")):
        parts = text.split(mark)
        if len(parts) > 1:
            return (how, [parse_rule(p) for p in parts])
    name, _, value = text.strip().partition("=")
    if name == "maxversions" and value.isdigit() and int(value) > 0:
        return ("versions", int(value))
    found = re.fullmatch(r"(\d+)(us|ms|s|m|h|d)", value)
    if name == "maxage" and found and int(found.group(1)) > 0:
        return ("age", int(found.group(1)) * _UNITS_US[found.group(2)])
    raise ValueError(f"{text.strip()!r} is not a garbage collection rule: maxversions=N or maxage=7d, joined by || "
                     "or &&")


def _collectable(rule, cells, i, now):
    """Whether cell `i` (newest first) has been garbage under `rule` for more than a week."""
    how, value = rule
    if how == "versions":
        # Why the newer cell's time: the cell became one too many when the one that pushed it out was written
        return i >= value and cells[i - value][0] + _WEEK_US <= now
    if how == "age":
        return cells[i][0] + value + _WEEK_US <= now
    found = (_collectable(r, cells, i, now) for r in value)
    return any(found) if how == "any" else all(found)


class _Table:
    """One table's families and rows: {row key: {family: {qualifier: [(timestamp µs, value)] newest first}}}."""

    # Why keys apart: ranges and prefixes are bisects over the sorted row keys
    def __init__(self, families, declared):
        self.families = families  # family -> rule or None
        self.declared = declared  # the file's table, whose row count the result screen shows
        self.rows = {}
        self.keys = []


class WidecolBigtable:
    """Per part: the handlers of the `bt.` operations."""

    # Why the part itself: its tables, its latency, faults and counters are the part's
    def __init__(self, part):
        self.p = part
        self.tables = {}
        self.ops = {"bt.read": (self.read, False, "SELECT"), "bt.mutate": (self.mutate, True, "UPDATE"),
                    "bt.check": (self.check, True, "UPDATE"), "bt.rmw": (self.rmw, True, "UPDATE"),
                    "bt.drop": (self.drop_prefix, True, "DELETE"), "bt.sample": (self.sample, False, "SELECT"),
                    "bt.families": (self.families, False, "SELECT")}

    # Why: the CQL client refuses a table that Bigtable has written
    def has_rows(self, name):
        table = self.tables.get(name)
        return table is not None and bool(table.rows)

    # ---- the request ---------------------------------------------------------------------------------------------------
    def handle(self, op, kw, ctx):
        handler, write, label = self.ops[op]
        p = self.p
        ctx.operation = label
        if p.down:
            ctx.latency_us = p._refused_us
            p._stats["errors"] += 1
            raise NoHostAvailable("Unable to complete the operation against any hosts",
                                  {p.name: "ConnectionRefusedError: [Errno 111] Connection refused"})
        total_us = (p._write_us if write else p._read_us) + p.extra_latency_ms * 1000
        limit_ms = p._write_timeout_ms if write else p._read_timeout_ms
        if total_us > limit_ms * 1000:
            ctx.latency_us = limit_ms * 1000
            p._stats["errors"] += 1
            raise (WriteTimeout if write else ReadTimeout)("Deadline Exceeded")
        ctx.latency_us = total_us
        ctx.detail = {"table": kw["table"]}
        try:
            reply = handler(self.table(kw["table"]), kw, ctx)
        except ClientError:
            p._stats["errors"] += 1
            raise
        p._stats["statements"] += 1
        p._stats["writes" if write else "reads"] += 1
        return reply

    def table(self, name):
        """A declared table as Bigtable keeps it."""
        found = self.tables.get(name)
        if found is not None:
            return found
        declared = self.p.tables.get(name)
        if declared is None:
            raise _fail(404, "NotFound", f"Table not found: projects/katta-project/instances/{self.p.name}/tables/{name}")
        if len(declared.partition) != 1 or declared.clustering:
            raise _fail(400, "FailedPrecondition",
                        f"a Bigtable table has one row key: declare {name!r} in {self.p.name}.cql with PRIMARY KEY of "
                        "one column, the other columns being its column families")
        if declared.data:
            raise _fail(400, "FailedPrecondition", f"table {name!r} holds rows written with CQL; use one client for it")
        default = ("age", declared.default_ttl * 1_000_000) if declared.default_ttl else None
        families = {f: default for f in declared.columns if f != declared.partition[0]}
        for family, rule in (declared.families or {}).items():
            families[family] = parse_rule(rule)
        made = self.tables[name] = _Table(families, declared)
        return made

    # ---- rows ----------------------------------------------------------------------------------------------------------
    def now_us(self):
        return self.p._clock.epoch_ms * 1000

    def collect(self, table, key):
        """Remove what has been garbage for a week; the row goes with its last cell."""
        row = table.rows.get(key)
        if row is None:
            return None
        now = self.now_us()
        for family, columns in list(row.items()):
            rule = table.families[family]
            if rule is None:
                continue
            for qualifier, cells in list(columns.items()):
                kept = [c for i, c in enumerate(cells) if not _collectable(rule, cells, i, now)]
                if len(kept) != len(cells):
                    self.p._stats["expired_cells"] += len(cells) - len(kept)
                    if kept:
                        columns[qualifier] = kept
                    else:
                        del columns[qualifier]
            if not columns:
                del row[family]
        if not row:
            self.remove(table, key)
            return None
        return row

    # Why: a row without cells does not exist
    def remove(self, table, key):
        del table.rows[key]
        del table.keys[bisect_left(table.keys, key)]
        table.declared.rows -= 1

    def cells(self, table, key):
        """A row's cells [(family, qualifier, timestamp, value, labels)] in the service's order."""
        row = self.collect(table, key)
        if row is None:
            return []
        order = list(table.families)
        return [(family, qualifier, ts, value, ())
                for family in sorted(row, key=order.index)
                for qualifier in sorted(row[family])
                for ts, value in row[family][qualifier]]

    # ---- reads ---------------------------------------------------------------------------------------------------------
    def read(self, table, kw, ctx):
        """The rows named by keys and ranges (none: all of them), filtered, in key order, up to `limit`."""
        keys, ranges, limit, flt = kw["keys"], kw["ranges"], kw["limit"], kw["filter"]
        wanted = set(k for k in keys if k in table.rows)
        for start, start_in, end, end_in in ranges:
            a = 0 if start is None else (bisect_left if start_in else bisect_right)(table.keys, start)
            b = len(table.keys) if end is None else (bisect_right if end_in else bisect_left)(table.keys, end)
            wanted.update(table.keys[a:b])
        candidates = table.keys if not keys and not ranges else sorted(wanted)
        out, examined = [], 0
        for key in list(candidates):
            if limit and len(out) >= limit:
                break
            examined += 1
            cells = self.cells(table, key)
            if flt is not None and cells:
                cells = self.apply(flt, key, cells)
            if cells:
                out.append((key, cells))
        self.p._stats["rows_examined"] += examined
        self.p._stats["rows_returned"] += len(out)
        ctx.detail.update(rows=len(out), examined=examined)
        return out

    def apply(self, flt, key, cells):
        """What a filter leaves of a row's cells."""
        what = flt[0]
        if what == "chain":
            for one in flt[1]:
                cells = self.apply(one, key, cells)
                if not cells:
                    break
            return cells
        if what == "union":
            out = [c for one in flt[1] for c in self.apply(one, key, cells)]
            out.sort(key=lambda c: (c[0], c[1], -c[2]))
            return out
        if what == "condition":
            branch = flt[2] if self.apply(flt[1], key, cells) else flt[3]
            return [] if branch is None else self.apply(branch, key, cells)
        arg = flt[1]
        if what == "pass":
            return cells
        if what == "block":
            return []
        if what == "key":
            return cells if re.fullmatch(arg, key, re.DOTALL) else []
        if what == "sample":
            return cells if self.p._stream.random() < arg else []
        if what == "family":
            return [c for c in cells if re.fullmatch(arg, c[0])]
        if what == "qualifier":
            return [c for c in cells if re.fullmatch(arg, c[1], re.DOTALL)]
        if what == "value":
            return [c for c in cells if re.fullmatch(arg, c[3], re.DOTALL)]
        if what == "exact":
            return [c for c in cells if c[3] == arg]
        if what == "timestamps":
            start, end = arg
            return [c for c in cells if (start is None or c[2] >= start) and (end is None or c[2] < end)]
        if what == "columns":
            family, start, start_in, end, end_in = arg
            return [c for c in cells if c[0] == family and _between(c[1], start, start_in, end, end_in)]
        if what == "values":
            start, start_in, end, end_in = arg
            return [c for c in cells if _between(c[3], start, start_in, end, end_in)]
        if what == "row_offset":
            return cells[arg:]
        if what == "row_limit":
            return cells[:arg]
        if what == "column_limit":
            seen, out = {}, []
            for c in cells:
                at = (c[0], c[1])
                seen[at] = seen.get(at, 0) + 1
                if seen[at] <= arg:
                    out.append(c)
            return out
        if what == "strip":
            return [(*c[:3], b"", c[4]) for c in cells]
        return [(*c[:4], (*c[4], arg)) for c in cells]  # a label

    def sample(self, table, kw, ctx):
        """Row keys that split the table. Why only the end: a small table is one tablet."""
        size = sum(len(key) + sum(len(q) + len(v) + 8 for columns in row.values() for q, cells in columns.items()
                                  for _, v in cells) for key, row in table.rows.items())
        return [(b"", size)]

    # Why: what list_column_families and exists ask
    def families(self, table, kw, ctx):
        return dict(table.families)

    # ---- writes ----------------------------------------------------------------------------------------------------------
    def checked(self, table, key, mutations):
        """Refuse what the service refuses, before anything is stored."""
        if not key:
            raise _bad("Row keys must be non-empty")
        if len(key) > _MAX_KEY:
            raise _bad(f"Row key is longer than {_MAX_KEY} bytes")
        if not mutations:
            raise _bad("No mutations provided")
        if len(mutations) > _MAX_MUTATIONS:
            raise _bad(f"Too many mutations: at most {_MAX_MUTATIONS}")
        for m in mutations:
            if m[0] in ("set", "add", "cells", "family") and m[1] not in table.families:
                raise _bad(f"unknown column family {m[1]!r}: declare it as a column of the table in {self.p.name}.cql")
            if m[0] == "set":
                if m[3] is not None and m[3] % 1000:
                    raise _bad("Timestamp granularity mismatch. Expected a multiple of 1000 (millisecond precision)")
                if len(m[4]) > _MAX_VALUE:
                    raise _bad("The value of a cell is at most 100 MB")

    def write(self, table, key, mutations):
        """Apply checked mutations to one row, all of them at once."""
        row = table.rows.get(key)
        if row is None:
            row = table.rows[key] = {}
            insort(table.keys, key)
            table.declared.rows += 1
        for m in mutations:
            what = m[0]
            if what == "set":
                _, family, qualifier, ts, value = m
                _insert(row.setdefault(family, {}).setdefault(qualifier, []), self.now_us() if ts is None else ts, value)
            elif what == "cells":
                _, family, qualifier, start, end = m
                columns = row.get(family, {})
                kept = [c for c in columns.get(qualifier, ())
                        if start is not None and c[0] < start or end is not None and c[0] >= end]
                if kept:
                    columns[qualifier] = kept
                else:
                    columns.pop(qualifier, None)
            elif what == "family":
                row.pop(m[1], None)
            else:
                row.clear()
        for family in [f for f, columns in row.items() if not columns]:
            del row[family]
        if not row:
            self.remove(table, key)

    def mutate(self, table, kw, ctx):
        """Each entry is one row, atomic on its own: [error message or None] per entry."""
        out = []
        for key, mutations in kw["entries"]:
            try:
                self.checked(table, key, mutations)
                self.write(table, key, mutations)
                out.append(None)
            except ClientError as err:
                out.append(err.response["Error"]["Message"])
        if len(out) > 1:
            ctx.units = len(out)
        ctx.detail.update(rows=len(out))
        return out

    def check(self, table, kw, ctx):
        """Check-and-mutate: whether the filter keeps any cell of the row decides which mutations run."""
        key, predicate = kw["key"], kw["predicate"]
        true, false = kw["true"], kw["false"]
        if not true and not false:
            raise _bad("No mutations provided")
        for mutations in (true, false):
            if mutations:
                self.checked(table, key, mutations)
        cells = self.cells(table, key)
        matched = bool(cells if predicate is None or not cells else self.apply(predicate, key, cells))
        chosen = true if matched else false
        if chosen:
            self.write(table, key, chosen)
        ctx.detail.update(rows=1, matched=matched)
        return matched

    def rmw(self, table, kw, ctx):
        """Read-modify-write: append to or add to a column's latest value, and answer the new cells."""
        key, rules = kw["key"], kw["rules"]
        if not rules:
            raise _bad("No rules provided")
        self.checked(table, key, [("set", family, q, None, b"") for _, family, q, _ in rules])
        row = self.collect(table, key) or {}
        made, latest = [], {}
        # Why all computed first: the request is atomic, one bad increment changes nothing
        for what, family, qualifier, amount in rules:
            cells = row.get(family, {}).get(qualifier)
            ts, value = latest.get((family, qualifier)) or (cells[0] if cells else (0, None))
            if what == "append":
                value = (value or b"") + amount
            else:
                if value is not None and len(value) != 8:
                    raise _bad("increment on non 64-bit value")
                total = amount + (0 if value is None else _I64.unpack(value)[0])
                if not -(2 ** 63) <= total < 2 ** 63:
                    raise _bad("increment overflows a 64-bit value")
                value = _I64.pack(total)
            latest[(family, qualifier)] = (max(self.now_us(), ts), value)
        for (family, qualifier), (ts, value) in latest.items():
            made.append((family, qualifier, ts, value, ()))
        self.write(table, key, [("set", f, q, ts, v) for f, q, ts, v, _ in made])
        ctx.detail.update(rows=1)
        return made

    # Why: the SDK's admin delete of a key range
    def drop_prefix(self, table, kw, ctx):
        prefix = kw["prefix"]
        if not prefix:
            raise _bad("The row key prefix must be non-empty")
        a = bisect_left(table.keys, prefix)
        gone = [k for k in table.keys[a:] if k.startswith(prefix)]
        for key in gone:
            self.remove(table, key)
        ctx.detail.update(rows=len(gone))

    # ---- the part's state ------------------------------------------------------------------------------------------------
    def flush(self):
        for table in self.tables.values():
            table.declared.rows -= len(table.keys)
            table.rows.clear()
            table.keys.clear()

    def snapshot(self):
        """{table: [{row_key, cells: {"family:qualifier": [[timestamp ms, value]]}}]} of the Bigtable tables."""
        out = {}
        for name, table in self.tables.items():
            rows = []
            for key in list(table.keys):
                if self.collect(table, key) is None:
                    continue
                cells = {}
                for family, qualifier, ts, value, _ in self.cells(table, key):
                    cells.setdefault(f"{family}:{_shown(qualifier)}", []).append([ts // 1000, _shown(value)])
                rows.append({"row_key": _shown(key), "cells": cells})
            out[name] = rows
        return out


def _shown(value):
    """Bytes as text when they are text, else as hex, for snapshots."""
    try:
        text = value.decode("utf-8")
        if text.isprintable():
            return text
    except UnicodeDecodeError:
        pass
    return {"$bytes": value.hex()}


def _insert(cells, ts, value):
    """Put a cell in a newest-first list; the same timestamp is overwritten."""
    at = 0
    while at < len(cells) and cells[at][0] > ts:
        at += 1
    if at < len(cells) and cells[at][0] == ts:
        cells[at] = (ts, value)
    else:
        cells.insert(at, (ts, value))


# Why: a range with open or closed ends
def _between(v, start, start_in, end, end_in):
    if start is not None and (v < start or v == start and not start_in):
        return False
    return end is None or v < end or v == end and end_in
