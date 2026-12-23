# index_fn.py -- the function that puts changed restaurants into the search engine. The queue starts it.
# Calibration design (correct): the message only names the restaurant; the function writes what the store holds now, so a
# message that comes twice or late still writes the newest listing.
import json

from katta import docs, search

listings = docs("listings_docs")["listings"]
index = search("restaurant_index")


def handler(event, context=None):
    """Why an error is not caught: the queue then gives the batch again, and writing a listing twice does no harm."""
    for record in event["Records"]:
        put_in_index(json.loads(record["body"])["restaurant_id"])


def put_in_index(restaurant_id):
    """Why the whole document each time: it replaces whatever the index held of the restaurant."""
    doc = listings.find_one({"_id": restaurant_id})
    if doc is None:
        return
    dishes = doc["dishes"]
    # Why words holds the whole dishes too: a search matches either, with one exact lookup.
    words = sorted(set(dishes) | {word for dish in dishes for word in dish.split()})
    index.index(index="restaurants", id=restaurant_id,
                body={"rid": restaurant_id, "name": doc["name"], "area": doc["area"], "eta": doc["eta_minutes"],
                      "open": doc["is_open"], "dishes": dishes, "words": words})
