# Names both sides use in the cases.

def put(key, family, qualifier, value, at=None):
    row = table.direct_row(key)
    row.set_cell(family, qualifier, value, timestamp=at)
    return row.commit().code


def cells(row):
    if row is None:
        return None
    return {f: {q.decode(): [c.value for c in vs] for q, vs in cols.items()} for f, cols in row.cells.items()}


def keys(**kw):
    return [r.row_key.decode() for r in table.read_rows(**kw)]


def seed():
    for k in ["a#1", "a#2", "a#10", "b#1", "c"]:
        put(k, "stats", "n", k.encode())
    return 5


def at(seconds):
    return datetime.datetime(2026, 1, 1, tzinfo=datetime.timezone.utc) + datetime.timedelta(seconds=seconds)


def now(seconds=0):
    return datetime.datetime.now(datetime.timezone.utc) + datetime.timedelta(seconds=seconds)
