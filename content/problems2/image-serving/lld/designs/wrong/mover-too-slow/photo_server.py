# photo_server.py -- the server's handlers. Copies are set on the canvas.
# Calibration design (correct): the upload keeps a draft and queues its name; a worker moves it to object storage. A view
# reads the draft first, so a photo is there as soon as its upload answers.
import json
import secrets

from katta import APIRouter, BaseModel, HTTPException, blob, kv, queue
from katta import BotoCoreError, ClientError

router = APIRouter()
drafts = kv("drafts")
bucket = blob("photos")
jobs = queue("move_jobs")
# Why problem.yaml's own limit: 413 must be given exactly past it.
PHOTO_MAX = 10_000
# Why 9 bytes: 12 letters and digits, about 4.7e21 names, so a random name is never met twice.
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
    # Why the draft first: the worker writes the object before it deletes the draft, so this order never misses both.
    try:
        draft = drafts.get_item(Key={"image_id": image_id}, ConsistentRead=True).get("Item")
        stored = draft or json.loads(bucket.get_object(Key=image_id)["Body"].read())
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
    try:
        image_id = save(restaurant_id, photo)
    except (ClientError, BotoCoreError):
        fail(503, "unavailable")
    publish(image_id)
    return {"image_id": image_id, "restaurant_id": restaurant_id}


def save(restaurant_id, photo):
    """Why the condition: the table creates the draft only if the name is free, so two servers cannot share one."""
    for _ in range(MAX_TRIES):
        image_id = secrets.token_urlsafe(NAME_BYTES)
        try:
            drafts.put_item(
                Item={"image_id": image_id, "restaurant_id": restaurant_id, "photo": photo},
                ConditionExpression="attribute_not_exists(image_id)",
            )
            return image_id
        except ClientError as e:
            if e.response["Error"]["Code"] != "ConditionalCheckFailedException":
                raise
    raise RuntimeError("no free name after several tries")


def publish(image_id):
    """Why its own function: the move can wait, and the draft already answers the views."""
    try:
        jobs.send_message(MessageBody=json.dumps({"image_id": image_id}))
    except (ClientError, BotoCoreError):
        pass  # Why: the photo is kept and views from its draft; a lost message only leaves it unmoved
