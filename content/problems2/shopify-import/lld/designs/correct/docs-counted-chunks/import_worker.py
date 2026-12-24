# import_worker.py -- the worker that imports the chunks of one list. Copies are set on the canvas.
# Sample (correct): a chunk is counted only if it is still the next one, so a repeated message counts nothing twice.
import json

from katta import docs
from katta import DuplicateKeyError

imports = docs("imports")
chunks = docs("chunks")
products = docs("products")


def put_product(product_id, value):
    """Writes the product unless a later import has. Why the number in the condition: a slow second worker of an older
    import may still be writing long after."""
    older = {"_id": product_id, "no": {"$lte": value["no"]}}
    if products.update_one(older, {"$set": value}).matched_count:
        return
    try:
        products.insert_one({"_id": product_id, **value})
    except DuplicateKeyError:
        # Why once more: the product is there, from a later import (which stays) or made just now by an older one.
        products.update_one(older, {"$set": value})


def on_message(msg):
    """Why no catch: a failed write leaves the message in the queue, and the work goes on at the next chunk."""
    import_id = json.loads(msg["Body"])["import_id"]
    while True:
        doc = imports.find_one({"_id": import_id})
        n = doc["next"]
        if n >= doc["chunks"]:
            return
        rows = chunks.find_one({"_id": f"{doc['upload']}.{n}"})["rows"]
        # Why one write for each product: each has its own values. Why the mark: a row that a later row of the list
        # overrides is never written, so a slow second delivery cannot put it back after the later one.
        good = {r["product_id"]: {"name": r["name"], "cents": r["cents"], "no": doc["no"]}
                for r in rows if r["cents"] >= 0 and not r.get("skip")}
        for product_id, value in good.items():
            put_product(product_id, value)
        # Why: every chunk before this one is full, except that the last one is found from the end.
        first = doc["total"] - len(rows) if n + 1 == doc["chunks"] else n * len(rows)
        bad = [first + i for i, r in enumerate(rows, 1) if r["cents"] < 0]
        # Why next in the filter: only one delivery counts this chunk.
        imports.update_one({"_id": import_id, "next": n},
                           {"$inc": {"next": 1, "done": len(rows) - len(bad), "failed": len(bad)}, "$push": {"errors": bad}})
