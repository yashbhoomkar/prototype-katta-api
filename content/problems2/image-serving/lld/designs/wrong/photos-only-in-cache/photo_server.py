# photo_server.py -- the server's handlers. Copies are set on the canvas.
# Calibration design (wrong): the photos live only in the cache (see README).
import json
import secrets

from katta import APIRouter, BaseModel, HTTPException, redis
from katta import ConnectionError

router = APIRouter()
cache = redis("photo_cache")
# Why problem.yaml's own limit: 413 must be given exactly past it.
PHOTO_MAX = 10_000
# Why 9 bytes: 12 letters and digits, so a random name almost never collides among billions of photos.
NAME_BYTES = 9


# Why a model: the body is declared as in FastAPI; main.py has already checked its types (24-FORMATS.md 14.2).
class Upload(BaseModel):
    photo: str


def fail(status, code):
    """The description's error body, {"error": code}."""
    raise HTTPException(status, detail={"error": code})


@router.get("/images/{image_id}")
def view_photo(image_id: str):
    """Why: customers view a photo on a menu page (problem.yaml, GET /images/{image_id}); 200 or 404."""
    try:
        hit = cache.get(image_id)
    except ConnectionError:
        fail(503, "unavailable")
    if hit is None:
        fail(404, "not_found")
    return json.loads(hit)


@router.post("/restaurants/{restaurant_id}/images")
def upload_photo(restaurant_id: str, body: Upload):
    """Why: a restaurant uploads a photo and gets its name (problem.yaml, POST); 200, 400 or 413."""
    photo = body.photo
    # Why before anything is kept: a refused photo must store nothing.
    if photo == "":
        fail(400, "empty_photo")
    if len(photo) > PHOTO_MAX:
        fail(413, "too_large")
    image_id = secrets.token_urlsafe(NAME_BYTES)
    answer = {"image_id": image_id, "restaurant_id": restaurant_id, "photo": photo}
    # Wrong on purpose: a cache loses entries when it is full, emptied or down, and there is no other copy.
    try:
        cache.set(image_id, json.dumps(answer, ensure_ascii=False))
    except ConnectionError:
        fail(503, "unavailable")
    return {"image_id": image_id, "restaurant_id": restaurant_id}
