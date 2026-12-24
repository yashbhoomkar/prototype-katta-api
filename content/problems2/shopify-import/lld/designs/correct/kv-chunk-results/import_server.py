# import_server.py -- the server's handlers. Copies are set on the canvas.
# Sample (correct): key-value; one message for each chunk, each writes its own result.
import hashlib
import json
import uuid

from katta import APIRouter, HTTPException, kv, queue, Key
from katta import BotoCoreError, ClientError

router = APIRouter()
imports = kv("imports")
chunks = kv("chunks")
results = kv("results")
products = kv("products")
counters = kv("counters")
jobs = queue("import_jobs")
# Why 100: a chunk stays far below the 400 KB of an item, and a worker is done with it in a moment.
CHUNK = 100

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
    """Stores the list once and gives the import's item. Why the chunks first, under a new name: the item then points
    at a whole list, and a repeat cannot mix its rows with the first one's."""
    item = imports.get_item(Key={"import_id": import_id}, ConsistentRead=True).get("Item")
    if item:
        return item
    upload = uuid.uuid4().hex
    rows = marked(rows)
    pieces = [rows[i:i + CHUNK] for i in range(0, len(rows), CHUNK)]
    # Why one write for each chunk: the store takes one item at a time here.
    for n, piece in enumerate(pieces):
        chunks.put_item(Item={"upload": upload, "n": n, "rows": piece})
    # Why a number from one counter: a later import has a higher one, so an older one can never write over its products.
    # Two imports are accepted a minute at the most, so one counter is enough.
    number = counters.update_item(Key={"name_of": "imports"}, UpdateExpression="ADD n :one",
                                  ExpressionAttributeValues={":one": 1}, ReturnValues="UPDATED_NEW")["Attributes"]["n"]
    item = {"import_id": import_id, "import_no": number, "upload": upload, "total": len(rows), "chunks": len(pieces)}
    try:
        imports.put_item(Item=item, ConditionExpression="attribute_not_exists(import_id)")
        return item
    except ClientError as e:
        if e.response["Error"]["Code"] != "ConditionalCheckFailedException":
            raise
    return imports.get_item(Key={"import_id": import_id}, ConsistentRead=True)["Item"]


@router.post("/imports", status_code=202)
def start_import(body: dict):
    """Why the messages also on a repeat: the first try may have failed half way; a chunk with a result is skipped."""
    import_id, rows = checked(body)
    try:
        item = keep(import_id, rows)
        for n in range(int(item["chunks"])):
            jobs.send_message(MessageBody=json.dumps({"upload": item["upload"], "n": n, "size": CHUNK, "no": int(item["import_no"])}))
    except (ClientError, BotoCoreError):
        fail(503, "unavailable")
    return {"import_id": import_id}


def state(import_id):
    """The import's item and the results written so far, in chunk order. Why read and not counted: no counter can be
    counted twice, because a chunk has one result."""
    item = imports.get_item(Key={"import_id": import_id}, ConsistentRead=True).get("Item")
    if item is None:
        fail(404, "not_found")
    page = {"KeyConditionExpression": Key("upload").eq(item["upload"]), "ConsistentRead": True}
    found = []
    while True:
        reply = results.query(**page)
        found += reply["Items"]
        if "LastEvaluatedKey" not in reply:
            return item, found
        page["ExclusiveStartKey"] = reply["LastEvaluatedKey"]


@router.get("/imports/{import_id}")
def show_import(import_id: str):
    """Why finished when every chunk has its result."""
    try:
        item, found = state(import_id)
    except (ClientError, BotoCoreError):
        fail(503, "unavailable")
    return {"status": "finished" if len(found) == item["chunks"] else "running",
            "done": sum(int(r["done"]) for r in found), "failed": sum(len(r["bad"]) for r in found),
            "total": int(item["total"])}


@router.get("/imports/{import_id}/errors")
def show_errors(import_id: str):
    """Why from the results: each holds its bad rows, and they come in chunk order."""
    try:
        found = state(import_id)[1]
    except (ClientError, BotoCoreError):
        fail(503, "unavailable")
    return {"errors": [{"row": int(n), "reason": "invalid_cents"} for r in found for n in r["bad"]]}


@router.get("/products/{product_id}")
def show_product(product_id: str):
    """Why one lookup by the key."""
    try:
        item = products.get_item(Key={"product_id": product_id}, ConsistentRead=True).get("Item")
    except (ClientError, BotoCoreError):
        fail(503, "unavailable")
    if item is None:
        fail(404, "not_found")
    return {"name": item["name"], "cents": int(item["cents"])}
