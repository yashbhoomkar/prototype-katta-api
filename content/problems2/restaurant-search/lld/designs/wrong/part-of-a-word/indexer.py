# Wrong on purpose: th must not find pad thai.
# indexer.py -- the worker that puts changed restaurants into the search engine. Copies are set on the canvas.
# Calibration design (correct): the message only names the restaurant; the worker writes what the database holds now, so a
# message that comes twice or late still writes the newest listing.
import json

from katta import search, sql

db = sql("listings_db")
index = search("restaurant_index")


def on_message(msg):
    """Why the whole document each time: writing it twice gives the same index. An error leaves the message for later."""
    restaurant_id = json.loads(msg["Body"])["restaurant_id"]
    row = db.execute("SELECT name, area, eta_minutes, dishes, is_open FROM restaurants WHERE id = %s",
                     (restaurant_id,)).fetchone()
    if row is None:
        return
    name, area, eta, dishes, is_open = row
    dishes = json.loads(dishes)
    # Why words holds the whole dishes too: a search matches either, with one exact lookup.
    # Wrong on purpose: every beginning of a word is indexed, as for suggestions while typing. Up to 15 letters, as such
    # indexes do.
    words = sorted(set(dishes) | {word[:n] for dish in dishes for word in dish.split() for n in range(1, min(len(word), 15) + 1)})
    index.index(index="restaurants", id=restaurant_id,
                body={"rid": restaurant_id, "name": name, "area": area, "eta": eta, "open": bool(is_open),
                      "dishes": dishes, "words": words})
