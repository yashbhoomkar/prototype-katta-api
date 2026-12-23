# photo_server.py -- the server's handlers. Copies are set on the canvas.
# Calibration design (wrong): the cache keeps the photo only, so a hit drops the restaurant (see README).
import json
import secrets

from katta import APIRouter, BaseModel, HTTPException, UniqueViolation, blob, redis, sql
from katta import BotoCoreError, ClientError, ConnectionError, OperationalError

router = APIRouter()
bucket = blob("photos")
db = sql("photos_db")
cache = redis("photo_cache")
# Why 1 day: the longest problem.yaml lets a copy keep a photo.
CACHE_SECONDS = 24 * 60 * 60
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


def cached(image_id):
    """Why its own function: a cache that cannot be reached counts as a miss, so the stores still answer."""
    try:
        return cache.get(image_id)
    except ConnectionError:
        return None


def keep(image_id, answer):
    """Why: the cache only saves the next lookup, so a failure to fill it is not the caller's problem."""
    try:
        cache.set(image_id, json.dumps(answer, ensure_ascii=False), ex=CACHE_SECONDS)
    except ConnectionError:
        pass  # Why: the answer comes from the stores anyway


@router.get("/images/{image_id}")
def view_photo(image_id: str):
    """Why: customers view a photo on a menu page (problem.yaml, GET /images/{image_id}); 200 or 404."""
    hit = cached(image_id)
    if hit is not None:
        # Wrong on purpose: the answer of a hit must be the answer of a miss.
        return {"image_id": image_id, "photo": json.loads(hit)["photo"]}
    answer = load(image_id)
    keep(image_id, answer)
    return answer


def load(image_id):
    """Why the row first: it says whether the photo exists, and it is the cheaper read for an unknown name."""
    # Why 503: a store that cannot be reached is not the caller's mistake, and a photo must not read as missing.
    try:
        row = db.execute("SELECT restaurant_id FROM photos WHERE image_id = %s", (image_id,)).fetchone()
        if row is None:
            fail(404, "not_found")
        photo = bucket.get_object(Key=image_id)["Body"].read().decode("utf-8")
    except (OperationalError, ClientError, BotoCoreError):
        fail(503, "unavailable")
    return {"image_id": image_id, "restaurant_id": row[0], "photo": photo}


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
    except (OperationalError, ClientError, BotoCoreError):
        fail(503, "unavailable")
    return {"image_id": image_id, "restaurant_id": restaurant_id}


def save(restaurant_id, photo):
    """Why bytes before the row: an upload that breaks half way leaves a stray object, never a name without a photo."""
    for _ in range(MAX_TRIES):
        image_id = secrets.token_urlsafe(NAME_BYTES)
        try:
            # Why If-None-Match: a taken name must not have its photo overwritten.
            bucket.put_object(Key=image_id, Body=photo.encode("utf-8"), ContentType="text/plain", IfNoneMatch="*")
        except ClientError as e:
            if e.response["Error"]["Code"] != "PreconditionFailed":
                raise
            continue
        try:
            db.execute("INSERT INTO photos (image_id, restaurant_id) VALUES (%s, %s)", (image_id, restaurant_id))
        except UniqueViolation:
            continue
        return image_id
    raise RuntimeError("no free name after several tries")
