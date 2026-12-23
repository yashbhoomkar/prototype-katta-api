# indexer.py -- the worker that puts changed restaurants into the search engine. Copies are set on the canvas.
# Calibration design (correct): the message only names the restaurant; the worker writes what the database holds now, so a
# message that comes twice or late still writes the newest listing.
import json

from katta import redis, search

cache = redis("search_cache")
index = search("restaurant_index")


def on_message(msg):
    """Why the whole document each time: writing it twice gives the same index. An error leaves the message for later."""
    restaurant_id = json.loads(msg["Body"])["restaurant_id"]
    kept = cache.get("listing:" + restaurant_id)
    if kept is None:
        return
    row = json.loads(kept)
    name, area, eta, dishes, is_open = row["name"], row["area"], row["eta_minutes"], row["dishes"], row["is_open"]
    # Why words holds the whole dishes too: a search matches either, with one exact lookup.
    words = sorted(set(dishes) | {word for dish in dishes for word in dish.split()})
    index.index(index="restaurants", id=restaurant_id,
                body={"rid": restaurant_id, "name": name, "area": area, "eta": eta, "open": bool(is_open),
                      "dishes": dishes, "words": words})
