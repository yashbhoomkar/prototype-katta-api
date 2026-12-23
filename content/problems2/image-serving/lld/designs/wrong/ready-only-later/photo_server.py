# photo_server.py -- the server's handlers. Copies are set on the canvas.
# Calibration design (wrong): the upload only queues the photo, and a worker stores it later (see README).
import json
import secrets

from katta import APIRouter, BaseModel, HTTPException, blob, queue
from katta import BotoCoreError, ClientError

router = APIRouter()
bucket = blob("photos")
jobs = queue("move_jobs")
# Why problem.yaml's own limit: 413 must be given exactly past it.
PHOTO_MAX = 10_000
# Why 9 bytes: 12 letters and digits, about 4.7e21 names, so a random name is never met twice.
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
    image_id = secrets.token_urlsafe(NAME_BYTES)
    # Wrong on purpose: the name is given out before anything can be read under it.
    try:
        jobs.send_message(MessageBody=json.dumps({"image_id": image_id, "restaurant_id": restaurant_id, "photo": photo}))
    except (ClientError, BotoCoreError):
        fail(503, "unavailable")
    return {"image_id": image_id, "restaurant_id": restaurant_id}
