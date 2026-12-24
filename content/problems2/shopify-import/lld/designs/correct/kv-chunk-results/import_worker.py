# import_worker.py -- the worker that imports one chunk of a list. Copies are set on the canvas.
# Sample (correct): the result of a chunk is written after its products, under the chunk's own key.
import json

from katta import kv
from katta import ClientError

chunks = kv("chunks")
results = kv("results")
products = kv("products")


def on_message(msg):
    """Why a chunk with a result is left: a late second delivery must not put old prices back.
    Why no catch: a failed write leaves the message in the queue."""
    job = json.loads(msg["Body"])
    key = {"upload": job["upload"], "n": job["n"]}
    if results.get_item(Key=key, ConsistentRead=True).get("Item"):
        return
    rows = chunks.get_item(Key=key, ConsistentRead=True)["Item"]["rows"]
    # Why the mark: a row that a later row of the list overrides is never written, so chunks may run in any order.
    # One write for each product: the store takes one item at a time here.
    good = [r for r in rows if r["cents"] >= 0 and not r.get("skip")]
    for row in good:
        try:
            # Why the number in the condition: a slow second worker of an older import may still be writing long after.
            products.put_item(Item={"product_id": row["product_id"], "name": row["name"], "cents": row["cents"],
                                    "import_no": job["no"]},
                              ConditionExpression="attribute_not_exists(product_id) OR import_no <= :n",
                              ExpressionAttributeValues={":n": job["no"]})
        except ClientError as e:
            # Why: a later import wrote this product, and it stays.
            if e.response["Error"]["Code"] != "ConditionalCheckFailedException":
                raise
    bad = [job["n"] * job["size"] + i for i, r in enumerate(rows, 1) if r["cents"] < 0]
    results.put_item(Item={**key, "done": len(rows) - len(bad), "bad": bad})
