# code_server.py -- the server's handlers. Copies are set on the canvas.
# Sample (correct): documents; each phone has three places used in turn, so the oldest of the last 3 codes decides the limit.
import re
import secrets
import time

from katta import APIRouter, BaseModel, HTTPException, docs
from katta import ConnectionFailure, DuplicateKeyError

router = APIRouter()
phones = docs("phones")
codes = docs("codes")
# Why: the limits the problem sets.
MAX_CODES = 3
WINDOW_S = 600
LIFE_S = 300
MAX_TRIES = 5
# Why 16 bytes: a request_id that can be guessed would let a stranger use up the tries.
ID_BYTES = 16
# Why 8: a bot asks several times at once for one phone; a loop without an end could never answer.
MAX_WRITES = 8
PHONE = re.compile(r"[0-9]{8,15}")


# Why a model: the body is declared as in FastAPI; main.py has already checked its types.
class Ask(BaseModel):
    phone: str


class Typed(BaseModel):
    code: str


def fail(status, code):
    """The description's error body, {"error": code}."""
    raise HTTPException(status, detail={"error": code})


def place(number):
    """Why in turn: the place of code number n is the one of code n-3, the oldest that still counts."""
    return f"p{number % MAX_CODES}"


def add_text(phone, request_id, code):
    """False at the limit. Why the condition on n: it rises with every code, so it tells that nobody was in between."""
    for _ in range(MAX_WRITES):
        now = time.time()
        doc = phones.find_one({"_id": phone})
        number = doc["n"] if doc else 0
        old = (doc or {}).get(place(number))
        if old and old["sent_at"] > now - WINDOW_S:
            return False
        entry = {"request_id": request_id, "code": code, "sent_at": now}
        if doc is None:
            try:
                phones.insert_one({"_id": phone, "n": 1, place(0): entry})
                return True
            except DuplicateKeyError:
                continue  # Why: another request made the document, so look again
        if phones.update_one({"_id": phone, "n": number}, {"$set": {place(number): entry}, "$inc": {"n": 1}}).matched_count:
            return True
    fail(503, "unavailable")


@router.post("/codes", status_code=201)
def send_code(body: Ask):
    """Why the code is saved before the text: a text must never name a code that cannot be checked."""
    if not PHONE.fullmatch(body.phone):
        fail(400, "invalid_phone")
    request_id, code = secrets.token_urlsafe(ID_BYTES), f"{secrets.randbelow(1000000):06d}"
    try:
        codes.insert_one({"_id": request_id, "code": code, "until": time.time() + LIFE_S, "tries": 0, "used": False})
        added = add_text(body.phone, request_id, code)
    except ConnectionFailure:
        fail(503, "unavailable")
    if not added:
        fail(429, "too_many")
    return {"request_id": request_id, "wait_seconds": 30}


@router.post("/codes/{request_id}/check")
def check_code(request_id: str, body: Typed):
    """Why the conditions in the filters: two checks at once are decided by the database, one after the other."""
    try:
        live = {"_id": request_id, "used": False, "tries": {"$lt": MAX_TRIES}, "until": {"$gt": time.time()}}
        if codes.update_one({**live, "code": body.code}, {"$set": {"used": True}}).matched_count:
            return {"signed_in": True}
        wrong = codes.update_one({**live, "code": {"$ne": body.code}}, {"$inc": {"tries": 1}}).matched_count
        known = wrong or codes.find_one({"_id": request_id}) is not None
    except ConnectionFailure:
        fail(503, "unavailable")
    if wrong:
        fail(403, "wrong_code")
    if not known:
        fail(404, "not_found")
    fail(410, "ended")


@router.get("/sms/{phone}")
def show_texts(phone: str):
    """Why from n: the three places read in the order they were filled are oldest first."""
    try:
        doc = phones.find_one({"_id": phone})
    except ConnectionFailure:
        fail(503, "unavailable")
    since = time.time() - WINDOW_S
    texts = []
    if doc:
        for number in range(doc["n"], doc["n"] + MAX_CODES):
            entry = doc.get(place(number))
            if entry and entry["sent_at"] > since:
                texts.append({"request_id": entry["request_id"], "code": entry["code"]})
    return {"code": texts[-1]["code"] if texts else "", "texts": texts}
