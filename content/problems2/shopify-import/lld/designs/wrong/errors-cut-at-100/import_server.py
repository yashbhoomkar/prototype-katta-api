# import_server.py -- the server's handlers. Copies are set on the canvas.
# Sample (correct): SQL; the list is stored and queued, a worker takes it in batches.
import hashlib
import json

from katta import APIRouter, HTTPException, sql, queue
from katta import BotoCoreError, ClientError, OperationalError

router = APIRouter()
db = sql("import_db")
jobs = queue("import_jobs")
# Why 1000: rows stored with one statement.
INSERT_ROWS = 1000

def fail(status, code):
    """The description's error body, {"error": code}."""
    raise HTTPException(status, detail={"error": code})


def checked(body):
    """(import_id, rows). Why the id is made from the key: a repeat finds the same import without another index."""
    rows = body.get("rows") or []
    if not rows:
        fail(400, "empty_list")
    return hashlib.sha256(str(body.get("import_key")).encode()).hexdigest()[:32], rows


@router.post("/imports", status_code=202)
def start_import(body: dict):
    """Why one transaction for the import and its rows: an accepted list is there whole. Why the message also on a
    repeat: the first try may have failed after the save."""
    import_id, rows = checked(body)
    try:
        with db.transaction():
            new = db.execute("INSERT INTO imports (import_id, total, next_row, done, failed) VALUES (%s, %s, 1, 0, 0) "
                             "ON CONFLICT (import_id) DO NOTHING", (import_id, len(rows))).rowcount
            for start in range(0, len(rows) if new else 0, INSERT_ROWS):
                part = rows[start:start + INSERT_ROWS]
                marks = ", ".join(["(%s, %s, %s, %s, %s)"] * len(part))
                db.execute("INSERT INTO import_rows (import_id, row_no, product_id, name, cents) VALUES " + marks,
                           [v for i, r in enumerate(part, start + 1)
                            for v in (import_id, i, r["product_id"], r["name"], r["cents"])])
        jobs.send_message(MessageBody=json.dumps({"import_id": import_id}))
    except (OperationalError, ClientError, BotoCoreError):
        fail(503, "unavailable")
    return {"import_id": import_id}


def state(import_id):
    """The import's row. Why here: two endpoints answer not found the same way."""
    row = db.execute("SELECT total, next_row, done, failed FROM imports WHERE import_id = %s", (import_id,)).fetchone()
    if row is None:
        fail(404, "not_found")
    return row


@router.get("/imports/{import_id}")
def show_import(import_id: str):
    """Why the status follows from the place: it cannot disagree with the counts, which are in the same row."""
    try:
        total, next_row, done, failed = state(import_id)
    except OperationalError:
        fail(503, "unavailable")
    return {"status": "finished" if next_row > total else "running", "done": done, "failed": failed, "total": total}


@router.get("/imports/{import_id}/errors")
def show_errors(import_id: str):
    """Why from the stored rows below the place reached: they are the bad rows found so far."""
    try:
        next_row = state(import_id)[1]
        rows = db.execute("SELECT row_no FROM import_rows WHERE import_id = %s AND row_no < %s AND cents < 0 ORDER BY row_no LIMIT 100",
                          (import_id, next_row)).fetchall()
    except OperationalError:
        fail(503, "unavailable")
    return {"errors": [{"row": r[0], "reason": "invalid_cents"} for r in rows]}


@router.get("/products/{product_id}")
def show_product(product_id: str):
    """Why one lookup by the key."""
    try:
        row = db.execute("SELECT name, cents FROM products WHERE product_id = %s", (product_id,)).fetchone()
    except OperationalError:
        fail(503, "unavailable")
    if row is None:
        fail(404, "not_found")
    return {"name": row[0], "cents": row[1]}
