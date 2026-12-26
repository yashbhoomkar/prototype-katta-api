"""SELECT of the wide-column part: which partitions a WHERE clause reaches, filtering, ordering, aggregates and pages.

Why its own file: reading is where Cassandra's rules live (what needs ALLOW FILTERING, the token order of a scan, the
names of aggregate columns), and widecol.py stays the writes and the part's plumbing. Checked against Cassandra 5 by
test/twins/cassandra.
"""

import struct
import uuid as _uuid

from .widecol_cql import CqlError
from .widecol_rows import order_value, span

_MASK = (1 << 64) - 1
# Why 5000: the driver's default fetch_size; a result larger than one page is read page by page
DEFAULT_FETCH = 5000
_FILTERING = ("Cannot execute this query as it might involve data filtering and thus may have unpredictable "
              "performance. If you want to execute this query despite the performance unpredictability, use ALLOW "
              "FILTERING")


# ---- the order of partitions in a scan ---------------------------------------------------------------------------

# Why: a 64-bit rotate, part of MurmurHash3
def _rot(x, r):
    return ((x << r) | (x >> (64 - r))) & _MASK


# Why: MurmurHash3's final mixing step
def _fmix(k):
    k = ((k ^ (k >> 33)) * 0xFF51AFD7ED558CCD) & _MASK
    k = ((k ^ (k >> 33)) * 0xC4CEB9FE1A85EC53) & _MASK
    return k ^ (k >> 33)


def murmur3(data):
    """Cassandra's Murmur3Partitioner token. Why written here: a scan returns partitions in token order, which looks
    random to the reader and must not look sorted. Why signed tail bytes: Cassandra's variant differs from the
    standard hash exactly there."""
    h1 = h2 = 0
    c1, c2 = 0x87C37B91114253D5, 0x4CF5AD432745937F
    blocks = len(data) // 16
    for i in range(blocks):
        k1, k2 = struct.unpack_from("<QQ", data, i * 16)
        h1 ^= (_rot((k1 * c1) & _MASK, 31) * c2) & _MASK
        h1 = ((_rot(h1, 27) + h2) * 5 + 0x52DCE729) & _MASK
        h2 ^= (_rot((k2 * c2) & _MASK, 33) * c1) & _MASK
        h2 = ((_rot(h2, 31) + h1) * 5 + 0x38495AB5) & _MASK
    tail = data[blocks * 16:]
    k1 = k2 = 0
    for i, byte in enumerate(tail):
        signed = byte - 256 if byte > 127 else byte
        if i < 8:
            k1 ^= (signed << (8 * i)) & _MASK
        else:
            k2 ^= (signed << (8 * (i - 8))) & _MASK
    if len(tail) > 8:
        h2 ^= (_rot((k2 * c2) & _MASK, 33) * c1) & _MASK
    if tail:
        h1 ^= (_rot((k1 * c1) & _MASK, 31) * c2) & _MASK
    h1 ^= len(data)
    h2 ^= len(data)
    h1 = (h1 + h2) & _MASK
    h2 = (h2 + h1) & _MASK
    h1 = (_fmix(h1) + _fmix(h2)) & _MASK
    signed = h1 - (1 << 64) if h1 >> 63 else h1
    # Why: the smallest long is Cassandra's "no token"
    return (1 << 63) - 1 if signed == -(1 << 63) else signed


# Why: the bytes a key value has on the wire, which is what the partitioner hashes
def _key_bytes(v, ctype):
    if ctype in ("text", "ascii"):
        return v.encode("utf-8")
    if ctype == "int":
        return struct.pack(">i", v)
    if ctype in ("bigint", "timestamp"):
        return struct.pack(">q", v)
    if ctype == "boolean":
        return b"\x01" if v else b"\x00"
    if ctype == "double":
        return struct.pack(">d", v)
    if isinstance(v, _uuid.UUID):
        return v.bytes
    return bytes(v)


def token_of(table, pk):
    """The token of a partition key; several columns are joined as Cassandra's composite type joins them."""
    parts = [_key_bytes(v, table.columns[c]) for c, v in zip(table.partition, pk)]
    if len(parts) == 1:
        return murmur3(parts[0])
    return murmur3(b"".join(struct.pack(">H", len(p)) + p + b"\x00" for p in parts))


# ---- WHERE -------------------------------------------------------------------------------------------------------

_TESTS = {"=": lambda a, b: a == b, "<": lambda a, b: a < b, "<=": lambda a, b: a <= b, ">": lambda a, b: a > b,
          ">=": lambda a, b: a >= b}


# Why: a stored value against one relation; a null cell matches nothing, as in CQL
def holds(value, op, wanted, ctype):
    if value is None:
        return False
    if op == "IN":
        return value in wanted
    if op == "=":
        return value == wanted
    return _TESTS[op](order_value(value, ctype), order_value(wanted, ctype))


class Where:
    """The relations of a WHERE clause, sorted by what each column is."""

    # Why one pass: SELECT and DELETE check the same things about each column before they differ
    def __init__(self, part, table, where, values):
        self.pk, self.ck, self.other, self.token = {}, {}, [], []
        for col, op, term in where:
            if isinstance(col, tuple):
                if list(col[1]) != table.partition:
                    raise CqlError("The token() function must take the partition key columns in their order")
                if term[0] == "token":
                    given = tuple(part._value(t, values, c, table.columns[c]) for c, t in zip(table.partition, term[1]))
                    self.token.append((op, token_of(table, given)))
                else:
                    self.token.append((op, part._value(term, values, "token", "bigint")))
                continue
            if col not in table.columns:
                raise CqlError(f"Undefined column name {col}")
            ctype = table.columns[col]
            if op == "IN":
                wanted = part._in_values(term, values, col, ctype)
            else:
                wanted = part._value(term, values, col, ctype)
                if wanted is None:
                    raise CqlError(f"Invalid null value in condition for column {col}")
            if col in table.partition:
                if op not in ("=", "IN"):
                    raise CqlError("Only EQ and IN relation are supported on the partition key (unless you use the "
                                   "token() function)")
                if col in self.pk:
                    raise CqlError(f"{col} cannot be restricted by more than one relation if it includes an Equal")
                if len(table.partition) == 1 and ctype in ("text", "ascii", "blob") and any(
                        not v for v in (wanted if op == "IN" else [wanted])):
                    raise CqlError("Key may not be empty")
                self.pk[col] = wanted if op == "IN" else [wanted]
            elif col in table.clustering:
                held = self.ck.setdefault(col, [])
                if held and op in ("=", "IN"):
                    if any(o in ("=", "IN") for o, _ in held):
                        raise CqlError(f"{col} cannot be restricted by more than one relation if it includes an Equal")
                    raise CqlError(f"Column \"{col}\" cannot be restricted by both an equality and an inequality relation")
                if held and any(o in ("=", "IN") for o, _ in held):
                    raise CqlError(f"{col} cannot be restricted by more than one relation if it includes an Equal")
                held.append((op, wanted))
            else:
                self.other.append((col, op, wanted))

    def partition_keys(self, table):
        """Every partition key the relations name, in key order, or None when they do not name them all."""
        if not all(c in self.pk for c in table.partition):
            return None
        keys = [()]
        for c in table.partition:
            # Why sorted and unique: Cassandra answers an IN on the partition key in key order, each key once
            ordered = sorted(set(self.pk[c]), key=lambda v, t=table.columns[c]: order_value(v, t))
            keys = [k + (v,) for k in keys for v in ordered]
        return keys

    def clustering(self, table):
        """(the equality prefixes, the slice column and its bounds, the relations only filtering can check)."""
        prefixes, sliced, rest = [()], (None, []), []
        open_ = True
        blocked = None
        for c in table.clustering:
            rel = self.ck.get(c)
            if rel is None:
                open_ = False
                blocked = blocked or (c, False)
            elif not open_:
                rest.extend((c, op, v) for op, v in rel)
                self.gap = blocked
            elif rel[0][0] in ("=", "IN"):
                ordered = sorted(set(rel[0][1]), key=lambda v, t=table.columns[c]: order_value(v, t)) \
                    if rel[0][0] == "IN" else [rel[0][1]]
                prefixes = [p + (v,) for p in prefixes for v in ordered]
            else:
                sliced = (c, rel)
                open_ = False
                blocked = (c, True)
        return prefixes, sliced, rest

    gap = None


# ---- the statement -----------------------------------------------------------------------------------------------

def select(part, st, values, ctx, options):
    table = part.tables[st["table"]]
    now = part._clock.epoch_ms
    where = Where(part, table, st["where"], values)
    filtering = st["filtering"]
    keys = where.partition_keys(table)
    prefixes, sliced, rest = where.clustering(table)
    others = list(where.other)
    if keys is None:
        # Why: without the whole partition key every partition is read; only a bare scan (or token range, or one
        # indexed column) is allowed without ALLOW FILTERING
        keys = sorted(table.data, key=lambda pk: token_of(table, pk))
        indexed = table.indexed
        loose = bool(where.pk or where.ck) or any(c not in indexed or op != "=" for c, op, _ in others) or len(others) > 1
        if loose and not filtering:
            raise CqlError(_FILTERING)
        others += [(c, "IN", set(v)) for c, v in where.pk.items()]
        prefixes, sliced = [()], (None, [])
        rest = [(c, op, v) for c, rel in where.ck.items() for op, v in rel]
        if st["order"]:
            raise CqlError("ORDER BY is only supported when the partition key is restricted by an EQ or an IN.")
        for op, wanted in where.token:
            keys = [pk for pk in keys if _TESTS[op](token_of(table, pk), wanted)]
        rank = lambda pk: token_of(table, pk)
    else:
        if where.token:
            raise CqlError("Columns cannot be restricted by both a normal relation and a token relation")
        if rest and not filtering:
            column, sliced_before = where.gap
            if sliced_before:
                raise CqlError(f"Clustering column \"{rest[0][0]}\" cannot be restricted (preceding column \"{column}\" "
                               "is restricted by a non-EQ relation)")
            raise CqlError(f"PRIMARY KEY column \"{rest[0][0]}\" cannot be restricted as preceding column \"{column}\" "
                           "is not restricted")
        if others and not filtering and not (len(others) == 1 and others[0][0] in table.indexed and others[0][1] == "="):
            raise CqlError(_FILTERING)
        places = {pk: i for i, pk in enumerate(keys)}
        rank = places.__getitem__
    forward = _direction(table, st["order"])
    selectors, distinct, group = st["columns"], st["distinct"], st["group"]
    if selectors is None:
        selectors = [{"fn": None, "column": c, "name": c} for c in table.star]
    for s in selectors:
        if s["column"] is not None and s["column"] not in table.columns:
            raise CqlError(f"Undefined column name {s['column']}")
        if s["fn"] == "ttl" and (s["column"] in table.partition or s["column"] in table.clustering):
            raise CqlError(f"Cannot use selection function ttl on PRIMARY KEY part {s['column']}")
    if distinct and any(s["column"] not in table.partition for s in selectors):
        raise CqlError("SELECT DISTINCT queries must only request partition key columns and/or static columns")
    aggregate = bool(group) or any(s["fn"] in ("count", "sum", "min", "max", "avg") for s in selectors)
    if group and group != (table.partition + table.clustering)[:len(group)]:
        raise CqlError("Group by is currently only supported on the columns of the PRIMARY KEY, in their order")
    limit = None
    if st["limit"] is not None:
        limit = part._value(st["limit"], values, "[limit]", "int")
        if limit is None or limit <= 0:
            raise CqlError("LIMIT must be strictly positive")
    checks = [(c, op, v) for c, op, v in others + rest]
    examined = 0

    # Why a generator: a page or a LIMIT stops the reading as soon as it is full
    def rows():
        nonlocal examined
        for pk in list(keys):
            held = table.data.get(pk)
            if held is None:
                continue
            found = []
            for prefix in prefixes:
                a, b = span(table, held, prefix, sliced)
                found.extend(held.keys[a:b])
            if len(prefixes) > 1:
                found.sort()
            if not forward:
                found.reverse()
            for sk in found:
                if sk not in held.rows:
                    continue
                row = held.rows[sk]
                examined += 1
                cells = part._live_row(table, held, pk, sk, now)
                if cells is None:
                    continue
                if all(holds(row.key[c] if c in row.key else cells.get(c), op, v, table.columns[c]) for c, op, v in checks):
                    yield pk, sk, row, cells
                    if distinct:
                        break

    source = rows()
    # Why: with ORDER BY over several partitions Cassandra merges them by the clustering columns
    if st["order"] and len(keys) > 1:
        source = sorted(source, key=lambda r: r[1], reverse=not forward)
    names = [s["name"] for s in selectors]
    if aggregate:
        out = _aggregate(part, table, selectors, group, list(source))
        if limit is not None:
            out = out[:limit]
        reply = part._result(names, out)
    else:
        reply = _page(part, st, table, selectors, source, rank, forward, limit, options, names)
    part._stats["rows_examined"] += examined
    ctx.detail.update({"table": table.name, "rows": len(reply["rows"]), "examined": examined})
    part._stats["rows_returned"] += len(reply["rows"])
    # Why: a scan costs more than a point read, one more read for each thousand rows looked at
    ctx.latency_us += part._read_us * (examined // 1000)
    return reply


# Why: ORDER BY may only follow the clustering order or reverse all of it
def _direction(table, order):
    if not order:
        return True
    if [c for c, _ in order] != table.clustering[:len(order)]:
        raise CqlError("Order by currently only supports the ordering of columns following their declared order in the "
                       "PRIMARY KEY")
    flips = {(asc != (not table.desc[c])) for c, asc in order}
    if len(flips) > 1:
        raise CqlError("Unsupported order by relation")
    return not flips.pop()


# Why: one selected value of one row, in the shape the driver returns
def _cell(part, table, selector, row, cells):
    column = selector["column"]
    if selector["fn"] == "ttl":
        cell = row.cells.get(column)
        if cell is None or cell[1] is None:
            return None
        return -(-(cell[1] - part._clock.epoch_ms) // 1000)
    v = row.key[column] if column in row.key else cells.get(column)
    return part._out(v, table.columns[column])


def _page(part, st, table, selectors, source, rank, forward, limit, options, names):
    """One page of the result: fetch_size rows after the paging state, and the state for the next one."""
    fetch = options.get("fetch_size") or DEFAULT_FETCH
    state = options.get("paging_state")
    after, given = None, 0
    if state is not None:
        after, given = part._page_of(st, state)
    out, last = [], None
    ordered = bool(st["order"])
    for pk, sk, row, cells in source:
        if after is not None:
            # Why by the last row's key and not by a count: rows written between two pages must not repeat any
            last_rank, last_sk = after
            here = rank(pk)
            if ordered:
                # Why the rank stays ascending: a reverse sort is stable, so equal clustering values keep partition order
                behind = (sk, here) <= (last_sk, last_rank) if forward else \
                    sk > last_sk or (sk == last_sk and here <= last_rank)
            else:
                behind = here < last_rank or (here == last_rank and (sk <= last_sk if forward else sk >= last_sk))
            if behind:
                continue
        if limit is not None and given + len(out) >= limit:
            break
        out.append([_cell(part, table, s, row, cells) for s in selectors])
        last = (rank(pk), sk)
        if len(out) >= fetch:
            break
    reply = part._result(names, out)
    # Why a full page says "more": Cassandra does not look ahead, so the next page may be empty
    if len(out) >= fetch and (limit is None or given + len(out) < limit):
        reply["paging_state"] = part._keep_page(st, last, given + len(out))
    return reply


def _aggregate(part, table, selectors, group, found):
    """count, sum, min, max and avg over the whole result, or over each GROUP BY group."""
    groups = {}
    for pk, sk, row, cells in found:
        key = tuple(row.key[c] for c in group)
        groups.setdefault(key, []).append((row, cells))
    if not group:
        groups = {(): [(row, cells) for _, _, row, cells in found]}
    out = []
    for members in groups.values():
        line = []
        for s in selectors:
            fn, column = s["fn"], s["column"]
            if fn == "count" and column is None:
                line.append(len(members))
                continue
            got = [(row.key[column] if column in row.key else cells.get(column), row, cells) for row, cells in members]
            vals = [v for v, _, _ in got if v is not None]
            if fn is None or fn == "ttl":
                line.append(_cell(part, table, s, members[0][0], members[0][1]) if members else None)
                continue
            if fn == "count":
                line.append(len(vals))
                continue
            ctype = table.columns[column]
            if fn in ("sum", "avg"):
                if ctype not in ("int", "bigint", "double", "counter"):
                    raise CqlError(f"Invalid call to function {fn}: {column} is not a number")
                total = sum(vals) if ctype != "double" else float(sum(vals))
                if fn == "avg":
                    # Why cut towards zero: avg of an integer column is an integer in Cassandra
                    total = (total / len(vals) if ctype == "double" else int(total / len(vals))) if vals else type(total)(0)
                line.append(total)
            else:
                pick = (min if fn == "min" else max)(vals, key=lambda v: order_value(v, ctype)) if vals else None
                line.append(part._out(pick, ctype))
        out.append(line)
    return out
