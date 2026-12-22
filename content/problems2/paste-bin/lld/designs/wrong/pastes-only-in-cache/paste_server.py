# paste_server.py -- the server's handlers. Copies are set on the canvas.
# Calibration design (wrong): the cache is the only place a paste is kept (see README).
import secrets

from katta import APIRouter, BaseModel, HTTPException, redis

router = APIRouter()
cache = redis("paste_cache")
# Why problem.yaml's own limits: 400 and 413 must be given exactly at them.
ID_MAX = 32
BODY_MAX = 10_000
# Why 6 bytes: 8 letters and digits, about 2.8e14 ids, so a random pick almost never collides.
ID_BYTES = 6


# Why a model: the body is declared as in FastAPI; main.py has already checked its types (24-FORMATS.md 14.2).
class CreatePaste(BaseModel):
    body: str


def fail(status, code):
    """The description's error body, {"error": code}."""
    raise HTTPException(status, detail={"error": code})


@router.get("/pastes/{id}")
def open_paste(id: str):
    """Why: teammates open a paste (problem.yaml, GET /pastes/{id}); 200, 400 or 404."""
    if len(id) > ID_MAX:
        fail(400, "invalid_id")
    text = cache.get(id)
    if text is None:
        fail(404, "not_found")
    return {"id": id, "body": text}


@router.post("/pastes")
def create_paste(body: CreatePaste):
    """Why: engineers save a text and get its id (problem.yaml, POST /pastes); 200, 400 or 413."""
    text = body.body
    # Why before anything is kept: a refused text must store nothing.
    if text == "":
        fail(400, "empty_body")
    if len(text) > BODY_MAX:
        fail(413, "too_large")
    paste_id = secrets.token_urlsafe(ID_BYTES)
    # Wrong on purpose: a cache may drop any entry.
    cache.set(paste_id, text)
    return {"id": paste_id}
