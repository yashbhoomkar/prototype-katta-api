# api_a.py -- the server's handlers. api_b.py is the same code on a second group of servers, because one group can have
# only so many copies. Copies are set on the canvas.
# Calibration design (correct): listings in a key-value table, each change on an event stream in the order of its
# restaurant, a worker that fills a search engine, searches kept in a cache for 45 seconds.
import json

from katta import APIRouter, BaseModel, HTTPException, kv, redis, search, stream
from katta import BotoCoreError, ClientError, ConnectionError, KafkaError, TransportError

router = APIRouter()
table = kv("listings")
cache = redis("search_cache")
index = search("restaurant_index")
changes = stream("listing_changes")
# Why 45 seconds: an answer may be a minute behind the listings, and the index is some seconds behind already.
ANSWER_SECONDS = 45
# Why 10,000: every match is listed, and this is the most one search may ask a search engine for.
ALL_MATCHES = 10_000


# Why models: the bodies are declared as in FastAPI; main.py has already checked their types.
class Listing(BaseModel):
    name: str
    area: str
    eta_minutes: int
    dishes: list


class Opening(BaseModel):
    is_open: bool


def fail(status, code):
    """The description's error body, {"error": code}."""
    raise HTTPException(status, detail={"error": code})


def clean(text):
    """Why one function: queries and dish names are compared in lower case with single spaces."""
    return " ".join(text.lower().split())


def cached(key):
    """Why its own function: a cache that cannot be reached counts as a miss, so the search engine still answers."""
    try:
        return cache.get(key)
    except ConnectionError:
        return None


def keep(key, results):
    """Why: the cache only saves the next search, so a failure to fill it is not the caller's problem."""
    try:
        cache.set(key, json.dumps(results), ex=ANSWER_SECONDS)
    except ConnectionError:
        pass  # Why: the answer comes from the search engine anyway


def find(words, area):
    """Why one query: every match has the word; a whole dish scores above zero and so comes first."""
    body = {
        "size": ALL_MATCHES,
        "_source": ["rid", "name", "eta"],
        "query": {"bool": {
            "filter": [{"term": {"area": area}}, {"term": {"open": True}}, {"term": {"words": words}}],
            "should": [{"term": {"dishes": words}}],
        }},
        "sort": [{"_score": "desc"}, {"eta": "asc"}, {"name": "asc"}, {"rid": "asc"}],
    }
    try:
        hits = index.search(index="restaurants", body=body)["hits"]["hits"]
    except TransportError:
        fail(503, "unavailable")
    return [{"restaurant_id": h["_source"]["rid"], "name": h["_source"]["name"], "eta_minutes": h["_source"]["eta"]}
            for h in hits]


@router.get("/restaurants/search")
def search_restaurants(query: str, area: str):
    """Why: customers search for a dish in their area (problem.yaml); 200 or 400."""
    words = clean(query)
    if not words:
        fail(400, "empty_query")
    # Why both in the key: the same words find other restaurants in another area.
    key = "search:" + json.dumps([area, words])
    kept = cached(key)
    if kept is not None:
        return {"query": words, "area": area, "results": json.loads(kept)}
    results = find(words, area)
    keep(key, results)
    return {"query": words, "area": area, "results": results}


def publish(restaurant_id):
    """Why the restaurant as the key: its changes stay in order on one partition. 503 when it fails: sending again is safe."""
    try:
        changes.send(key=restaurant_id, value=restaurant_id).get(timeout=2)
    except KafkaError:
        fail(503, "unavailable")


def change(restaurant_id, expression, names, values, condition=None):
    """Why one update that returns the item: what was written and what was there before are read in the same step."""
    asked = {"Key": {"restaurant_id": restaurant_id}, "UpdateExpression": expression,
             "ExpressionAttributeValues": values, "ReturnValues": "ALL_NEW"}
    if names:
        asked["ExpressionAttributeNames"] = names
    if condition:
        asked["ConditionExpression"] = condition
    try:
        return table.update_item(**asked)["Attributes"]
    except ClientError as e:
        # Why only this code is a 404: any other is the table failing, not a restaurant that was never listed.
        if e.response["Error"]["Code"] == "ConditionalCheckFailedException":
            fail(404, "unknown_restaurant")
        fail(503, "unavailable")
    except BotoCoreError:
        fail(503, "unavailable")


@router.put("/restaurants/{restaurant_id}")
def list_restaurant(restaurant_id: str, body: Listing):
    """Why: a restaurant lists itself (problem.yaml); 200 or 400."""
    dishes = sorted({clean(dish) for dish in body.dishes} - {""})
    # Why before anything is kept: a refused listing changes nothing.
    if not dishes:
        fail(400, "empty_menu")
    if body.eta_minutes < 1:
        fail(400, "invalid_eta")
    # Why an update and not a put: is_open is not named, so a closed restaurant stays closed. A new one has none: open.
    item = change(restaurant_id, "SET #name = :name, area = :area, eta_minutes = :eta, dishes = :dishes",
                  {"#name": "name"}, {":name": body.name, ":area": body.area, ":eta": body.eta_minutes, ":dishes": dishes})
    publish(restaurant_id)
    return {"restaurant_id": restaurant_id, "dishes": len(dishes), "is_open": item.get("is_open", True)}


@router.put("/restaurants/{restaurant_id}/open")
def open_or_close(restaurant_id: str, body: Opening):
    """Why: a restaurant opens or closes (problem.yaml); 200 or 404."""
    # Why the condition: an update would otherwise make an item for a restaurant that was never listed.
    item = change(restaurant_id, "SET is_open = :open", None, {":open": body.is_open}, "attribute_exists(restaurant_id)")
    publish(restaurant_id)
    return {"restaurant_id": restaurant_id, "dishes": len(item["dishes"]), "is_open": body.is_open}
