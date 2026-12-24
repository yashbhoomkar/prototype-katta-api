# issue_server.py -- the server's handlers. Copies are set on the canvas.
# Sample (correct): a document for each item; inserted with the next number, which a unique index guards.
from katta import APIRouter, BaseModel, HTTPException, docs
from katta import ConnectionFailure, DuplicateKeyError, ReturnDocument

router = APIRouter()
items = docs("issues")

# Why: the limits of the problem: the longest title and the page size.
MAX_TITLE = 200
PAGE = 25
# Why this: it is above every number, so the first page starts here.
TOP = 2 ** 31 - 1
# Why 10: many items of one repository can arrive at once; a loop without an end could never answer.
MAX_TRIES = 10


# Why a model: the body is declared as in FastAPI; main.py has already checked its types.
class NewItem(BaseModel):
    item_key: str
    kind: str
    title: str


# Why a model: as above.
class Change(BaseModel):
    title: str
    is_open: bool


def fail(status, code):
    """The description's error body, {"error": code}."""
    raise HTTPException(status, detail={"error": code})


def below(after):
    """Why: "start" means from the newest; any other value is the next of the page before."""
    if after == "start":
        return TOP
    return int(after) if after.isdigit() else 0


def page(numbers):
    """Why one number more than a page was read: it tells whether another page follows."""
    shown = numbers[:PAGE]
    return {"numbers": shown, "next": str(shown[-1]) if len(numbers) > PAGE else "end"}


def number_for(repo, body):
    """Why no counter: a number is used only by the insert of its item, so there can be no gap."""
    for _ in range(MAX_TRIES):
        done = items.find_one({"repo": repo, "item_key": body.item_key})
        if done:
            return done["number"]
        last = items.find_one({"repo": repo}, sort=[("number", -1)])
        number = (last["number"] if last else 0) + 1
        try:
            items.insert_one({"repo": repo, "number": number, "item_key": body.item_key, "kind": body.kind,
                              "title": body.title, "open": True})
            return number
        except DuplicateKeyError:
            # Why again: the number or the key was taken in between; the next round sees which.
            continue
    fail(503, "unavailable")


@router.post("/repos/{repo}/items", status_code=201)
def open_item(repo: str, body: NewItem):
    """Why the title first: a refused item must not use a number."""
    if not 1 <= len(body.title) <= MAX_TITLE:
        fail(400, "invalid_title")
    try:
        number = number_for(repo, body)
    except ConnectionFailure:
        fail(503, "unavailable")
    return {"number": number}


@router.patch("/repos/{repo}/items/{number}")
def change_item(repo: str, number: int, body: Change):
    """Why one update: the item is found and changed in the same step."""
    try:
        item = items.find_one_and_update({"repo": repo, "number": number},
                                         {"$set": {"title": body.title, "open": body.is_open}},
                                         return_document=ReturnDocument.AFTER)
    except ConnectionFailure:
        fail(503, "unavailable")
    if item is None:
        fail(404, "not_found")
    return {"number": number, "title": item["title"], "is_open": item["open"]}


@router.get("/repos/{repo}/items/{number}")
def show_item(repo: str, number: int):
    """Why one document: the repository and the number are a unique index."""
    try:
        item = items.find_one({"repo": repo, "number": number})
    except ConnectionFailure:
        fail(503, "unavailable")
    if item is None:
        fail(404, "not_found")
    return {"kind": item["kind"], "title": item["title"], "is_open": item["open"]}


@router.get("/repos/{repo}/open-items")
def list_open(repo: str, after: str = "start"):
    """Why from the index on repo, open and number: only the documents of this page are read."""
    try:
        found = items.find({"repo": repo, "open": True, "number": {"$lt": below(after)}}).sort("number", -1).limit(PAGE + 1)
        numbers = [item["number"] for item in found]
    except ConnectionFailure:
        fail(503, "unavailable")
    return page(numbers)
