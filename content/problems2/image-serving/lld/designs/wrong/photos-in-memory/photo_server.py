# photo_server.py -- the server's handlers. Copies are set on the canvas.
# Calibration design (wrong): the photos live in each copy's own memory (see README).
import secrets

from katta import APIRouter, BaseModel, HTTPException

router = APIRouter()
# Wrong on purpose: each server copy has its own dict, and a restart empties it.
photos = {}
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
    if image_id not in photos:
        fail(404, "not_found")
    return {"image_id": image_id, **photos[image_id]}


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
    photos[image_id] = {"restaurant_id": restaurant_id, "photo": photo}
    return {"image_id": image_id, "restaurant_id": restaurant_id}
