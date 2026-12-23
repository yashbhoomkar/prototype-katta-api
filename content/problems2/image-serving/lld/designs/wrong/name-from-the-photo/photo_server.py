# photo_server.py -- the server's handlers. Copies are set on the canvas.
# Calibration design (wrong): the name is made from the picture itself (see README).
import hashlib
import json

from katta import APIRouter, BaseModel, HTTPException, blob
from katta import BotoCoreError, ClientError

router = APIRouter()
bucket = blob("photos")
# Why problem.yaml's own limit: 413 must be given exactly past it.
PHOTO_MAX = 10_000


# Why a model: the body is declared as in FastAPI; main.py has already checked its types (24-FORMATS.md 14.2).
class Upload(BaseModel):
    photo: str


def fail(status, code):
    """The description's error body, {"error": code}."""
    raise HTTPException(status, detail={"error": code})


@router.get("/images/{image_id}")
def view_photo(image_id: str):
    """Why: customers view a photo on a menu page (problem.yaml, GET /images/{image_id}); 200 or 404."""
    # Why 503 for every other error: only NoSuchKey says the photo does not exist.
    try:
        stored = json.loads(bucket.get_object(Key=image_id)["Body"].read())
    except ClientError as e:
        if e.response["Error"]["Code"] != "NoSuchKey":
            fail(503, "unavailable")
        fail(404, "not_found")
    except BotoCoreError:
        fail(503, "unavailable")
    return {"image_id": image_id, "restaurant_id": stored["restaurant_id"], "photo": stored["photo"]}


@router.post("/restaurants/{restaurant_id}/images")
def upload_photo(restaurant_id: str, body: Upload):
    """Why: a restaurant uploads a photo and gets its name (problem.yaml, POST); 200, 400 or 413."""
    photo = body.photo
    # Why before anything is kept: a refused photo must store nothing.
    if photo == "":
        fail(400, "empty_photo")
    if len(photo) > PHOTO_MAX:
        fail(413, "too_large")
    # Why the restaurant travels in the object: one write keeps both, so an upload cannot end half done.
    content = json.dumps({"restaurant_id": restaurant_id, "photo": photo}, ensure_ascii=False).encode("utf-8")
    try:
        image_id = save(hashlib.sha256(photo.encode("utf-8")).hexdigest()[:16], content)
    except (ClientError, BotoCoreError):
        fail(503, "unavailable")
    return {"image_id": image_id, "restaurant_id": restaurant_id}


def save(image_id, content):
    """Why no condition: the same picture is meant to land on the same object."""
    # Wrong on purpose: two uploads of one picture share a name, and the second replaces the first one's restaurant.
    bucket.put_object(Key=image_id, Body=content, ContentType="application/json")
    return image_id
