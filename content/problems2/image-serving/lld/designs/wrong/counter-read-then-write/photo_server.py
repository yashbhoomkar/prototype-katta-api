# photo_server.py -- the server's handlers. Copies are set on the canvas.
# Calibration design (wrong): the name is a counter that is read and then written (see README).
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
        image_id = save(content)
    except (ClientError, BotoCoreError):
        fail(503, "unavailable")
    return {"image_id": image_id, "restaurant_id": restaurant_id}


def next_number():
    """Why a counter object: short names, one after the other."""
    try:
        last = int(bucket.get_object(Key="counter")["Body"].read())
    except ClientError as e:
        if e.response["Error"]["Code"] != "NoSuchKey":
            raise
        last = 0
    # Wrong on purpose: another server can read the same number before this write lands.
    bucket.put_object(Key="counter", Body=str(last + 1))
    return last + 1


def save(content):
    """Why: the photo goes under the number just taken."""
    image_id = f"img-{next_number()}"
    bucket.put_object(Key=image_id, Body=content, ContentType="application/json")
    return image_id
