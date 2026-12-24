# unread_server.py -- the server's handlers. Copies are set on the canvas.
# Sample (wrong): Looks whether it was read first and counts later.
from katta import APIRouter, BaseModel, HTTPException, docs
from katta import ConnectionFailure, DuplicateKeyError, ReturnDocument

router = APIRouter()
people = docs("people")


# Why a model: the body is declared as in FastAPI; main.py has already checked its types.
class Message(BaseModel):
    message_key: str


def fail(status, code):
    """The description's error body, {"error": code}."""
    raise HTTPException(status, detail={"error": code})


def field(message_key):
    """Why hex: a key may hold a dot or a dollar sign, which mean something in a field name."""
    return "messages." + message_key.encode().hex()


def number(person_id):
    """Why one read: the number is kept in the person's document."""
    doc = people.find_one({"_id": person_id})
    return doc["unread"] if doc else 0


def apply(person_id, condition, update):
    """The document right after this change, or None when the condition did not hold.
    Why one call: the answer is then the number after our own change, not after somebody else's."""
    return people.find_one_and_update({"_id": person_id, **condition}, update, return_document=ReturnDocument.AFTER)


def add(person_id, name):
    """Why the condition: only a message that is not in the document raises the number, also when two arrive at once."""
    update = {"$set": {name: True}, "$inc": {"unread": 1}}
    doc = apply(person_id, {name: {"$exists": False}}, update)
    if doc:
        return doc["unread"]
    try:
        # Why an empty document first: the update above needs one, and a new person has none.
        people.insert_one({"_id": person_id, "unread": 0, "messages": {}})
    except DuplicateKeyError:
        pass  # Why: the document is there, made before or by a request at the same moment
    doc = apply(person_id, {name: {"$exists": False}}, update)
    return doc["unread"] if doc else number(person_id)


@router.post("/people/{person_id}/messages", status_code=201)
def receive(person_id: str, body: Message):
    """Why: a new message raises the number once."""
    try:
        return {"unread": add(person_id, field(body.message_key))}
    except ConnectionFailure:
        fail(503, "unavailable")


@router.post("/people/{person_id}/read")
def mark_read(person_id: str, body: Message):
    """Why the condition on True: only the first read of a message takes one off."""
    name = field(body.message_key)
    try:
        # Why read first: a message that arrives after this look gets 404, never an answer that skipped it. Keys are
        # never removed, so a message that was there stays there.
        doc = people.find_one({"_id": person_id})
        if doc is None or name.split(".")[1] not in doc["messages"]:
            fail(404, "not_found")
        changed = None
        if doc["messages"][name.split(".")[1]]:
            changed = apply(person_id, {}, {"$set": {name: False}, "$inc": {"unread": -1}})
        return {"unread": changed["unread"] if changed else number(person_id)}
    except ConnectionFailure:
        fail(503, "unavailable")


@router.get("/people/{person_id}/unread")
def unread(person_id: str):
    """Why: the red number."""
    try:
        return {"unread": number(person_id)}
    except ConnectionFailure:
        fail(503, "unavailable")
