# import_server.py -- the server's handlers. Copies are set on the canvas.
# Sample (correct): document database; the list is stored in chunks, a worker counts chunk by chunk.
import hashlib
import json
import uuid

from katta import APIRouter, HTTPException, ReturnDocument, docs, queue
from katta import BotoCoreError, ClientError, ConnectionFailure, DuplicateKeyError

router = APIRouter()
imports = docs("imports")
chunks = docs("chunks")
products = docs("products")
counters = docs("counters")
jobs = queue("import_jobs")
# Why 500: a chunk is far below the largest document, and a large list is only 100 of them.
CHUNK = 500

def fail(status, code):
    """The description's error body, {"error": code}."""
    raise HTTPException(status, detail={"error": code})


def checked(body):
    """(import_id, rows). Why the id is made from the key: a repeat finds the same import without another index."""
    rows = body.get("rows") or []
    if not rows:
        fail(400, "empty_list")
    return hashlib.sha256(str(body.get("import_key")).encode()).hexdigest()[:32], rows


def marked(rows):
    """The rows, with "skip" on each good row that a later good row of the same product overrides. Why here, before the
    chunks are cut: the later row counts, whichever chunk is written last. The row stays, so it is still counted."""
    last = {r["product_id"]: i for i, r in enumerate(rows) if r["cents"] >= 0}
    return [{**r, "skip": True} if r["cents"] >= 0 and last[r["product_id"]] != i else r for i, r in enumerate(rows)]


def keep(import_id, rows):
    """Stores the list once. Why the chunks first, under a new name: the import's document then points at a whole
    list, and a repeat cannot mix its rows with the first one's."""
    if imports.find_one({"_id": import_id}):
        return
    upload = uuid.uuid4().hex
    rows = marked(rows)
    pieces = [rows[i:i + CHUNK] for i in range(0, len(rows), CHUNK)]
    chunks.insert_many([{"_id": f"{upload}.{n}", "rows": piece} for n, piece in enumerate(pieces)])
    # Why a number from one counter: a later import has a higher one, so an older one can never write over its products.
    # Two imports are accepted a minute at the most, so one counter is enough.
    number = counters.find_one_and_update({"_id": "imports"}, {"$inc": {"n": 1}}, upsert=True,
                                          return_document=ReturnDocument.AFTER)["n"]
    try:
        imports.insert_one({"_id": import_id, "no": number, "upload": upload, "total": len(rows), "chunks": len(pieces),
                            "next": 0, "done": 0, "failed": 0, "errors": []})
    except DuplicateKeyError:
        pass  # Why: another request of the same key was first; its list counts


@router.post("/imports", status_code=202)
def start_import(body: dict):
    """Why the message also on a repeat: the first try may have failed after the save."""
    import_id, rows = checked(body)
    try:
        keep(import_id, rows)
        jobs.send_message(MessageBody=json.dumps({"import_id": import_id}))
    except (ConnectionFailure, ClientError, BotoCoreError):
        fail(503, "unavailable")
    return {"import_id": import_id}


def state(import_id):
    """The import's document. Why here: two endpoints answer not found the same way."""
    doc = imports.find_one({"_id": import_id})
    if doc is None:
        fail(404, "not_found")
    return doc


@router.get("/imports/{import_id}")
def show_import(import_id: str):
    """Why one document: the status and the counts are from the same moment."""
    try:
        doc = state(import_id)
    except ConnectionFailure:
        fail(503, "unavailable")
    status = "finished" if doc["next"] >= doc["chunks"] else "running"
    return {"status": status, "done": doc["done"], "failed": doc["failed"], "total": doc["total"]}


@router.get("/imports/{import_id}/errors")
def show_errors(import_id: str):
    """Why in the import's document: they are added by the same write that counts them."""
    try:
        doc = state(import_id)
    except ConnectionFailure:
        fail(503, "unavailable")
    return {"errors": [{"row": n, "reason": "invalid_cents"} for chunk in doc["errors"] for n in chunk]}


@router.get("/products/{product_id}")
def show_product(product_id: str):
    """Why one lookup by the _id."""
    try:
        doc = products.find_one({"_id": product_id})
    except ConnectionFailure:
        fail(503, "unavailable")
    if doc is None:
        fail(404, "not_found")
    return {"name": doc["name"], "cents": doc["cents"]}
