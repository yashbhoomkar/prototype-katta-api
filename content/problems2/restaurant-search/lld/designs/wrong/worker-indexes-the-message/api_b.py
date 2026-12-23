# Wrong on purpose: two changes at once can arrive in the other order, and the index then keeps the older one.
# api_a.py -- the server's handlers. api_b.py is the same code on a second group of servers, because one group can have
# only so many copies. Copies are set on the canvas.
# Calibration design (correct): listings in SQL, each change on a queue for the indexer, searches answered by a search
# engine and kept in a cache for 45 seconds.
import json

from katta import APIRouter, BaseModel, HTTPException, queue, redis, search, sql
from katta import BotoCoreError, ClientError, ConnectionError, OperationalError, TransportError

router = APIRouter()
db = sql("listings_db")
cache = redis("search_cache")
index = search("restaurant_index")
jobs = queue("index_jobs")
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


def publish(restaurant_id, name, area, eta_minutes, dishes, is_open):
    """Why 503 when it fails: the change is kept but the search would never show it; sending the request again is safe."""
    try:
        jobs.send_message(MessageBody=json.dumps({"restaurant_id": restaurant_id, "name": name, "area": area,
                                                  "eta_minutes": eta_minutes, "dishes": dishes, "is_open": is_open}))
    except (ClientError, BotoCoreError):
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
    try:
        # Why one statement that leaves is_open alone: a closed restaurant stays closed, even if it is closed this moment.
        row = db.execute(
            "INSERT INTO restaurants (id, name, area, eta_minutes, dishes) VALUES (%s, %s, %s, %s, %s) "
            "ON CONFLICT (id) DO UPDATE SET name = EXCLUDED.name, area = EXCLUDED.area, "
            "eta_minutes = EXCLUDED.eta_minutes, dishes = EXCLUDED.dishes RETURNING is_open",
            (restaurant_id, body.name, body.area, body.eta_minutes, json.dumps(dishes))).fetchone()
    except OperationalError:
        fail(503, "unavailable")
    publish(restaurant_id, body.name, body.area, body.eta_minutes, dishes, bool(row[0]))
    return {"restaurant_id": restaurant_id, "dishes": len(dishes), "is_open": bool(row[0])}


@router.put("/restaurants/{restaurant_id}/open")
def open_or_close(restaurant_id: str, body: Opening):
    """Why: a restaurant opens or closes (problem.yaml); 200 or 404."""
    try:
        # Why one update: it changes only a restaurant that exists, so a missing row means it was never listed.
        row = db.execute("UPDATE restaurants SET is_open = %s WHERE id = %s RETURNING dishes, name, area, eta_minutes",
                         (body.is_open, restaurant_id)).fetchone()
    except OperationalError:
        fail(503, "unavailable")
    if row is None:
        fail(404, "unknown_restaurant")
    publish(restaurant_id, row[1], row[2], row[3], json.loads(row[0]), body.is_open)
    return {"restaurant_id": restaurant_id, "dishes": len(json.loads(row[0])), "is_open": body.is_open}
