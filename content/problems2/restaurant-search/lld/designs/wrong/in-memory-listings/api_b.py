# Wrong on purpose: the listings live in this server's memory.
from katta import APIRouter, BaseModel, HTTPException

router = APIRouter()
# Why wrong: each copy has its own dict, and a restart empties it.
LISTINGS = {}


# Why models: the bodies are declared as in FastAPI.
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
    """Why: capitals and extra spaces do not matter."""
    return " ".join(text.lower().split())


@router.get("/restaurants/search")
def search_restaurants(query: str, area: str):
    """Why: searches this copy's listings, in the order problem.yaml gives."""
    words = clean(query)
    if not words:
        fail(400, "empty_query")
    found = []
    for rid, row in LISTINGS.items():
        dishes = row["dishes"]
        if row["is_open"] and row["area"] == area and (words in dishes or any(words in d.split() for d in dishes)):
            found.append((words not in dishes, row["eta_minutes"], row["name"], rid))
    return {"query": words, "area": area,
            "results": [{"restaurant_id": rid, "name": name, "eta_minutes": eta} for _, eta, name, rid in sorted(found)]}


@router.put("/restaurants/{restaurant_id}")
def list_restaurant(restaurant_id: str, body: Listing):
    """Why: a listing replaces the one before and keeps a closed restaurant closed."""
    dishes = sorted({clean(dish) for dish in body.dishes} - {""})
    if not dishes:
        fail(400, "empty_menu")
    if body.eta_minutes < 1:
        fail(400, "invalid_eta")
    is_open = LISTINGS.get(restaurant_id, {}).get("is_open", True)
    LISTINGS[restaurant_id] = {"name": body.name, "area": body.area, "eta_minutes": body.eta_minutes,
                               "dishes": dishes, "is_open": is_open}
    return {"restaurant_id": restaurant_id, "dishes": len(dishes), "is_open": is_open}


@router.put("/restaurants/{restaurant_id}/open")
def open_or_close(restaurant_id: str, body: Opening):
    """Why: opens or closes a listed restaurant."""
    row = LISTINGS.get(restaurant_id)
    if row is None:
        fail(404, "unknown_restaurant")
    row["is_open"] = body.is_open
    return {"restaurant_id": restaurant_id, "dishes": len(row["dishes"]), "is_open": body.is_open}
