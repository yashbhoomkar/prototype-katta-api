# Wrong on purpose: it trusts the message instead of reading the database.
# indexer.py -- the worker that puts changed restaurants into the search engine.
import json

from katta import search

index = search("restaurant_index")


def on_message(msg):
    """Writes the change the message carries."""
    change = json.loads(msg["Body"])
    dishes = change["dishes"]
    words = sorted(set(dishes) | {word for dish in dishes for word in dish.split()})
    index.index(index="restaurants", id=change["restaurant_id"],
                body={"rid": change["restaurant_id"], "name": change["name"], "area": change["area"],
                      "eta": change["eta_minutes"], "open": change["is_open"], "dishes": dishes, "words": words})
