# import_worker.py -- the worker that imports the rows of one list. Copies are set on the canvas.
# Sample (correct): each batch and the place reached are written in one transaction, so a repeat goes on from there.
import json

from katta import sql

db = sql("import_db")
# Why 500: a batch holds its locks for a few milliseconds only.
BATCH = 500


def one_batch(import_id):
    """Imports the next rows; False when none are left. Why the import's row is locked: a second delivery of the same
    message waits and then sees the new place, so no row is counted twice."""
    with db.transaction():
        total, next_row = db.execute("SELECT total, next_row FROM imports WHERE import_id = %s FOR UPDATE", (import_id,)).fetchone()
        if next_row > total:
            return False
        rows = db.execute("SELECT product_id, name, cents FROM import_rows WHERE import_id = %s AND row_no >= %s "
                          "AND row_no < %s ORDER BY row_no", (import_id, next_row, next_row + BATCH)).fetchall()
        # Why a dict: one statement may not change a product twice, and the later row counts.
        good = {r[0]: (r[1], r[2]) for r in rows if r[2] >= 0}
        if good:
            marks = ", ".join(["(%s, %s, %s)"] * len(good))
            # Why sorted: two imports lock the same products in the same order and cannot block each other for good.
            db.execute("INSERT INTO products (product_id, name, cents) VALUES " + marks +
                       " ON CONFLICT (product_id) DO UPDATE SET name = EXCLUDED.name, cents = EXCLUDED.cents",
                       [v for p in sorted(good) for v in (p, *good[p])])
        bad = sum(1 for r in rows if r[2] < 0)
        db.execute("UPDATE imports SET next_row = next_row + %s, failed = failed + %s WHERE import_id = %s",
                   (len(rows), bad, import_id))
        db.execute("UPDATE imports SET done = done + %s", (len(rows) - bad,))
        return True


def on_message(msg):
    """Why no catch: a failed batch leaves the message in the queue, and the work goes on where it stopped."""
    import_id = json.loads(msg["Body"])["import_id"]
    while one_batch(import_id):
        pass
