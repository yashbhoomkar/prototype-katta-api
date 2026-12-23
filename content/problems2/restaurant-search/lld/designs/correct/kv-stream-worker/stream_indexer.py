# stream_indexer.py -- the worker that puts changed restaurants into the search engine. Copies are set on the canvas.
# Calibration design (correct): one partition is read by one copy, so a restaurant's changes are handled in order; the
# worker writes what the table holds now, so a record read twice does no harm.
from katta import kv, search

table = kv("listings")
index = search("restaurant_index")


def on_message(record):
    """Why the whole document each time: writing it twice gives the same index. An error leaves the record for later."""
    restaurant_id = record.value
    item = table.get_item(Key={"restaurant_id": restaurant_id}, ConsistentRead=True).get("Item")
    if item is None:
        return
    dishes = list(item["dishes"])
    # Why words holds the whole dishes too: a search matches either, with one exact lookup.
    words = sorted(set(dishes) | {word for dish in dishes for word in dish.split()})
    index.index(index="restaurants", id=restaurant_id,
                body={"rid": restaurant_id, "name": item["name"], "area": item["area"], "eta": int(item["eta_minutes"]),
                      "open": item.get("is_open", True), "dishes": dishes, "words": words})
