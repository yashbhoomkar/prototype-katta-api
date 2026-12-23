# photo_server.py -- the server's handlers. Copies are set on the canvas.
# Calibration design (wrong): a non-English photo is checked in quadratic time (see README).
import json
import secrets

from katta import APIRouter, BaseModel, HTTPException, blob
from katta import BotoCoreError, ClientError

router = APIRouter()
bucket = blob("photos")
# Why problem.yaml's own limit: 413 must be given exactly past it.
PHOTO_MAX = 10_000
# Why 9 bytes: 12 letters and digits, so a random name almost never collides among billions of photos.
NAME_BYTES = 9
# Why a few tries: a collision is rare; a loop without a bound would never end.
MAX_TRIES = 5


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
    # Wrong on purpose: a loop inside a loop over the text; 10,000 characters make tens of millions of steps.
    if not photo.isascii():
        for i in range(len(photo)):
            for j in range(i):
                if photo[i] == "\x00" and photo[j] == "\x00":
                    fail(503, "unavailable")
    # Why the restaurant travels in the object: one write keeps both, so an upload cannot end half done.
    content = json.dumps({"restaurant_id": restaurant_id, "photo": photo}, ensure_ascii=False).encode("utf-8")
    try:
        image_id = save(content)
    except (ClientError, BotoCoreError):
        fail(503, "unavailable")
    return {"image_id": image_id, "restaurant_id": restaurant_id}


def save(content):
    """Why If-None-Match: the store creates the object only if the name is free, so two servers cannot share one."""
    for _ in range(MAX_TRIES):
        image_id = secrets.token_urlsafe(NAME_BYTES)
        try:
            bucket.put_object(Key=image_id, Body=content, ContentType="application/json", IfNoneMatch="*")
            return image_id
        except ClientError as e:
            # Why only this code is retried: any other error means the object was not written.
            if e.response["Error"]["Code"] != "PreconditionFailed":
                raise
    raise RuntimeError("no free name after several tries")
