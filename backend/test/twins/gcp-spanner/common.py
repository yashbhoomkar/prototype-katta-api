# Names both sides use in the cases.
COLS = ["code", "url", "hits"]


def put(*rows):
    with database.batch() as batch:
        batch.insert("links", COLS, list(rows))
    return len(rows)


def query(sql, **kw):
    with database.snapshot() as snapshot:
        return [list(r) for r in snapshot.execute_sql(sql, **kw)]


def read(keys, cols=COLS, **kw):
    with database.snapshot() as snapshot:
        return [list(r) for r in snapshot.read("links", cols, spanner.KeySet(keys=keys), **kw)]


def mutate(kind, rows, cols=COLS):
    with database.batch() as batch:
        getattr_free = {"insert": batch.insert, "update": batch.update, "replace": batch.replace,
                        "upsert": batch.insert_or_update}[kind]
        getattr_free("links", cols, rows)
    return len(rows)


def txn(fn):
    return database.run_in_transaction(fn)
