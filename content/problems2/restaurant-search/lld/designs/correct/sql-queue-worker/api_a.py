# api_a.py -- the server's handlers. api_b.py is the same code on a second group of servers, because one group can have
# only so many copies. Copies are set on the canvas.
# The design: listings in SQL, each change on a queue for the indexer, searches answered by a search
# engine and kept in a cache for 45 seconds.
# Why only HTTP here: routes, bodies and status codes; what both servers share is in listings.py.

from katta import APIRouter, BaseModel, HTTPException, queue, redis, search, sql
from katta import BotoCoreError, ClientError, OperationalError, TransportError
from listings import IndexJobs, ListingStore, Search, SearchCache, clean

router = APIRouter()
# Why made here, at import: one client of each for a copy of the server, handed to the only class that uses it.
store = ListingStore(sql("listings_db"))
finder = Search(search("restaurant_index"), SearchCache(redis("search_cache")))
jobs = IndexJobs(queue("index_jobs"))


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


@router.get("/restaurants/search")
def search_restaurants(query: str, area: str):
    """Why: customers search for a dish in their area; 200 or 400."""
    words = clean(query)
    if not words:
        fail(400, "empty_query")
    try:
        results = finder.restaurants(words, area)
    except TransportError:
        fail(503, "unavailable")
    return {"query": words, "area": area, "results": results}


def publish(restaurant_id):
    """Why 503 when it fails: the change is kept but the search would never show it; sending the request again is safe."""
    try:
        jobs.publish(restaurant_id)
    except (ClientError, BotoCoreError):
        fail(503, "unavailable")


@router.put("/restaurants/{restaurant_id}")
def list_restaurant(restaurant_id: str, body: Listing):
    """Why: a restaurant lists itself; 200 or 400."""
    dishes = sorted({clean(dish) for dish in body.dishes} - {""})
    # Why before anything is kept: a refused listing changes nothing.
    if not dishes:
        fail(400, "empty_menu")
    if body.eta_minutes < 1:
        fail(400, "invalid_eta")
    try:
        is_open = store.save(restaurant_id, body.name, body.area, body.eta_minutes, dishes)
    except OperationalError:
        fail(503, "unavailable")
    publish(restaurant_id)
    return {"restaurant_id": restaurant_id, "dishes": len(dishes), "is_open": is_open}


@router.put("/restaurants/{restaurant_id}/open")
def open_or_close(restaurant_id: str, body: Opening):
    """Why: a restaurant opens or closes; 200 or 404."""
    try:
        dishes = store.set_open(restaurant_id, body.is_open)
    except OperationalError:
        fail(503, "unavailable")
    if dishes is None:
        fail(404, "unknown_restaurant")
    publish(restaurant_id)
    return {"restaurant_id": restaurant_id, "dishes": len(dishes), "is_open": body.is_open}
