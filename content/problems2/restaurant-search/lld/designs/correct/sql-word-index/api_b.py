# api_a.py -- the server's handlers. api_b.py is the same code on a second group of servers, drawn twice on the canvas.
# Calibration design (correct): no search engine; SQL keeps the listings and a word table, and searches are answered from
# it and kept in a cache for 45 seconds.
import json

from katta import APIRouter, BaseModel, HTTPException, redis, sql
from katta import ConnectionError, OperationalError

router = APIRouter()
# Why one database for listings and words: a change is searchable as soon as it is committed, with no queue or worker.
db = sql("listings_db")
# Why a cache: most searches repeat, and a word search costs the database more than a lookup by key.
cache = redis("search_cache")
# Why 45 seconds: an answer may be a minute behind the listings, and a read replica can be some seconds behind already.
ANSWER_SECONDS = 45


# Why models: the bodies are declared as in FastAPI; main.py has already checked their types.
class Listing(BaseModel):
    name: str
    area: str
    eta_minutes: int
    dishes: list


class Opening(BaseModel):
    is_open: bool


def fail(status, code):
    """Why one helper: every refusal has the description's error body, {"error": code}."""
    raise HTTPException(status, detail={"error": code})


def clean(text):
    """Why one function: queries and dish names are compared in lower case with single spaces."""
    return " ".join(text.lower().split())


def cached(key):
    """Why its own function: a cache that cannot be reached counts as a miss, so the database still answers."""
    try:
        return cache.get(key)
    except ConnectionError:
        return None


def keep(key, results):
    """Why: the cache only saves the next search, so a failure to fill it is not the caller's problem."""
    try:
        cache.set(key, json.dumps(results), ex=ANSWER_SECONDS)
    except ConnectionError:
        pass  # Why: the answer comes from the database anyway


def find(words, area):
    """Why one statement: it sees the words and the listings of one moment, never half of a change."""
    try:
        # Why no LIMIT: every match is listed.
        rows = db.execute(
            "SELECT r.id, r.name, r.eta_minutes FROM dish_terms t JOIN restaurants r ON r.id = t.restaurant_id "
            "WHERE t.area = %s AND t.term = %s AND r.is_open "
            "ORDER BY t.whole DESC, r.eta_minutes, r.name, r.id",
            (area, words)).fetchall()
    except OperationalError:
        fail(503, "unavailable")
    return [{"restaurant_id": rid, "name": name, "eta_minutes": eta} for rid, name, eta in rows]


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


def terms_of(area, dishes):
    """The word rows of a menu in an area, as (area, term, is a whole dish).

    Why whole dishes and single words: a search matches either, with one exact lookup, never part of a word.
    """
    terms = set(dishes) | {word for dish in dishes for word in dish.split()}
    return {(area, term, term in dishes) for term in terms}


def change_terms(restaurant_id, before, after):
    """Why only the difference: a new menu mostly repeats the old one, and each row written costs the database work."""
    gone, new = before - after, after - before
    if gone:
        # Why one statement for all rows: one round trip, however many dishes left the menu.
        db.execute("DELETE FROM dish_terms WHERE area = %s AND restaurant_id = %s AND term IN ("
                   + ", ".join(["%s"] * len(gone)) + ")",
                   [next(iter(gone))[0], restaurant_id] + sorted(term for _, term, _ in gone))
    if new:
        values = [value for area, term, whole in sorted(new) for value in (area, term, whole, restaurant_id)]
        db.execute("INSERT INTO dish_terms (area, term, whole, restaurant_id) VALUES "
                   + ", ".join(["(%s, %s, %s, %s)"] * len(new)), values)


@router.put("/restaurants/{restaurant_id}")
def list_restaurant(restaurant_id: str, body: Listing):
    """Why: a restaurant lists itself (problem.yaml); 200 or 400."""
    dishes = {clean(dish) for dish in body.dishes} - {""}
    # Why before anything is kept: a refused listing changes nothing.
    if not dishes:
        fail(400, "empty_menu")
    if body.eta_minutes < 1:
        fail(400, "invalid_eta")
    try:
        # Why one transaction: a search sees the whole old listing or the whole new one, never half.
        with db.transaction():
            # Why first: it locks this restaurant's row, so two listings of one restaurant take turns, and it hands back
            # the listing it replaced. Why is_open is left alone: a closed restaurant stays closed.
            is_open, old_area, old_dishes = db.execute(
                "INSERT INTO restaurants (id, name, area, eta_minutes, dishes) VALUES (%s, %s, %s, %s, %s) "
                "ON CONFLICT (id) DO UPDATE SET name = EXCLUDED.name, area = EXCLUDED.area, "
                "eta_minutes = EXCLUDED.eta_minutes, dishes = EXCLUDED.dishes, "
                "replaced_area = restaurants.area, replaced_dishes = restaurants.dishes "
                "RETURNING is_open, replaced_area, replaced_dishes",
                (restaurant_id, body.name, body.area, body.eta_minutes, json.dumps(sorted(dishes)))).fetchone()
            before = set() if old_dishes is None else terms_of(old_area, set(json.loads(old_dishes)))
            change_terms(restaurant_id, before, terms_of(body.area, dishes))
    except OperationalError:
        # Why nothing to clean up: the transaction was rolled back, and sending again is safe.
        fail(503, "unavailable")
    return {"restaurant_id": restaurant_id, "dishes": len(dishes), "is_open": bool(is_open)}


@router.put("/restaurants/{restaurant_id}/open")
def open_or_close(restaurant_id: str, body: Opening):
    """Why: a restaurant opens or closes (problem.yaml); 200 or 404."""
    try:
        # Why one update: it changes only a restaurant that exists, so a missing row means it was never listed. The
        # search reads is_open from this row, so no word row has to change.
        row = db.execute("UPDATE restaurants SET is_open = %s WHERE id = %s RETURNING dishes",
                         (body.is_open, restaurant_id)).fetchone()
    except OperationalError:
        fail(503, "unavailable")
    if row is None:
        fail(404, "unknown_restaurant")
    return {"restaurant_id": restaurant_id, "dishes": len(json.loads(row[0])), "is_open": body.is_open}
