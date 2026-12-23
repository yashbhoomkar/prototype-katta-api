# photo_server.py -- the server's handlers. Copies are set on the canvas.
# Calibration design (wrong): the database has no replica (see README).
import secrets

from katta import APIRouter, BaseModel, HTTPException, UniqueViolation, sql
from katta import OperationalError

router = APIRouter()
db = sql("photos_db")
# Why problem.yaml's own limit: 413 must be given exactly past it.
PHOTO_MAX = 10_000
# Why pieces: a row is kept short, like a file cut into blocks.
PIECE = 2_000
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
    # Why no cache: the CDN answers nearly every view, and the database takes what it misses.
    return load(image_id)


def load(image_id):
    """Why the count first: it says how many pieces to read, and 0 says there is no such photo."""
    try:
        row = db.execute("SELECT restaurant_id, pieces FROM photos WHERE image_id = %s", (image_id,)).fetchone()
        if row is None:
            fail(404, "not_found")
        text = []
        # Wrong on purpose: one query for each piece, so a view the CDN misses costs six queries, not one.
        for n in range(row[1]):
            text.append(db.execute("SELECT body FROM pieces WHERE image_id = %s AND n = %s", (image_id, n)).fetchone()[0])
    except OperationalError:
        fail(503, "unavailable")
    return {"image_id": image_id, "restaurant_id": row[0], "photo": "".join(text)}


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
    except OperationalError:
        fail(503, "unavailable")
    return {"image_id": image_id, "restaurant_id": restaurant_id}


def save(restaurant_id, photo):
    """Why pieces before the row: the row makes the photo exist, so it is written only when every piece is in."""
    pieces = [photo[i:i + PIECE] for i in range(0, len(photo), PIECE)]
    for _ in range(MAX_TRIES):
        image_id = secrets.token_urlsafe(NAME_BYTES)
        try:
            for n, body in enumerate(pieces):
                db.execute("INSERT INTO pieces (image_id, n, body) VALUES (%s, %s, %s)", (image_id, n, body))
            db.execute("INSERT INTO photos (image_id, restaurant_id, pieces) VALUES (%s, %s, %s)", (image_id, restaurant_id, len(pieces)))
        except UniqueViolation:
            continue
        return image_id
    raise RuntimeError("no free name after several tries")
