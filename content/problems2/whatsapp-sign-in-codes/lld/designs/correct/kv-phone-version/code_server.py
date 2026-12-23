# code_server.py -- the server's handlers. Copies are set on the canvas.
# Sample (correct): a key-value table; the phone's texts are one item saved with a version, each code is changed by conditional updates.
import re
import secrets
import time

from katta import APIRouter, BaseModel, HTTPException, kv
from katta import BotoCoreError, ClientError

router = APIRouter()
phones = kv("phones")
codes = kv("codes")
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


def refused(e):
    """Why only this code is a "no": any other error means that we do not know what happened."""
    if e.response["Error"]["Code"] != "ConditionalCheckFailedException":
        raise e
    return True


def recent(phone):
    """The phone's texts of the last 10 minutes and the item's version; 0 is a phone never seen."""
    item = phones.get_item(Key={"phone": phone}, ConsistentRead=True).get("Item")
    if not item:
        return [], 0
    now = int(time.time() * 1000)
    return [t for t in item["texts"] if t["sent_ms"] > now - WINDOW_S * 1000], int(item["version"])


def add_text(phone, request_id, code):
    """False at the limit. Why the version: another request may have added a text after our read."""
    for _ in range(MAX_WRITES):
        texts, version = recent(phone)
        if len(texts) >= MAX_CODES:
            return False
        texts.append({"request_id": request_id, "code": code, "sent_ms": int(time.time() * 1000)})
        item = {"phone": phone, "texts": texts, "version": version + 1}
        try:
            if version == 0:
                phones.put_item(Item=item, ConditionExpression="attribute_not_exists(phone)")
            else:
                phones.put_item(Item=item, ConditionExpression="#v = :v", ExpressionAttributeNames={"#v": "version"},
                                ExpressionAttributeValues={":v": version})
            return True
        except ClientError as e:
            refused(e)
    fail(503, "unavailable")


@router.post("/codes", status_code=201)
def send_code(body: Ask):
    """Why the code is saved before the text: a text must never name a code that cannot be checked."""
    if not PHONE.fullmatch(body.phone):
        fail(400, "invalid_phone")
    request_id, code = secrets.token_urlsafe(ID_BYTES), f"{secrets.randbelow(1000000):06d}"
    try:
        # Why the limit is looked at first: a refused bot then writes nothing.
        if len(recent(body.phone)[0]) >= MAX_CODES:
            fail(429, "too_many")
        codes.put_item(Item={"request_id": request_id, "code": code, "until_ms": int((time.time() + LIFE_S) * 1000),
                             "tries": 0, "used": 0})
        added = add_text(body.phone, request_id, code)
    except (ClientError, BotoCoreError):
        fail(503, "unavailable")
    if not added:
        fail(429, "too_many")
    return {"request_id": request_id, "wait_seconds": 30}


def change(request_id, typed, update, same, values):
    """True if the code was live and matched `same`. Why one update: check and change are one step."""
    # Why only the names in use: an alias that no expression uses is refused.
    names = {"#c": "code", "#u": "used"}
    try:
        codes.update_item(Key={"request_id": request_id}, UpdateExpression=update,
                          ConditionExpression=f"#u = :zero AND tries < :max AND until_ms > :now AND #c {same} :code",
                          # Why aliases: these words may be reserved by the database.
                          ExpressionAttributeNames=names,
                          ExpressionAttributeValues={":zero": 0, ":max": MAX_TRIES, ":now": int(time.time() * 1000),
                                                     ":code": typed, **values})
        return True
    except ClientError as e:
        refused(e)
        return False


@router.post("/codes/{request_id}/check")
def check_code(request_id: str, body: Typed):
    """Why the right code first: it is the usual case and costs one write."""
    try:
        if change(request_id, body.code, "SET #u = :one", "=", {":one": 1}):
            return {"signed_in": True}
        wrong = change(request_id, body.code, "SET tries = tries + :one", "<>", {":one": 1})
        known = wrong or "Item" in codes.get_item(Key={"request_id": request_id}, ConsistentRead=True)
    except (ClientError, BotoCoreError):
        fail(503, "unavailable")
    if wrong:
        fail(403, "wrong_code")
    if not known:
        fail(404, "not_found")
    fail(410, "ended")


@router.get("/sms/{phone}")
def show_texts(phone: str):
    """Why one read: the texts are one item, already oldest first."""
    try:
        texts, _ = recent(phone)
    except (ClientError, BotoCoreError):
        fail(503, "unavailable")
    return {"code": texts[-1]["code"] if texts else "",
            "texts": [{"request_id": t["request_id"], "code": t["code"]} for t in texts]}
