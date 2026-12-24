# issue_server.py -- the server's handlers. Copies are set on the canvas.
# Sample (wrong): Takes the number before it checks the title.
from katta import APIRouter, BaseModel, HTTPException, sql
from katta import OperationalError

router = APIRouter()
db = sql("issue_db")

# Why: the limits of the problem: the longest title and the page size.
MAX_TITLE = 200
PAGE = 25
# Why this: it is above every number, so the first page starts here.
TOP = 2 ** 31 - 1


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
    """Why one transaction: a number is used only if its item is saved, so a crash leaves no gap."""
    with db.transaction():
        # Why an insert first: a lock needs a row, and a new repository has none.
        db.execute("INSERT INTO repos (repo, last_number) VALUES (%s, 0) ON CONFLICT (repo) DO NOTHING", (repo,))
        last = db.execute("SELECT last_number FROM repos WHERE repo = %s FOR UPDATE", (repo,)).fetchone()[0]
        done = db.execute("SELECT number FROM items WHERE repo = %s AND item_key = %s", (repo, body.item_key)).fetchone()
        if done is not None:
            return done[0]
        number = last + 1
        db.execute("INSERT INTO items (repo, number, item_key, kind, title, open) VALUES (%s, %s, %s, %s, %s, TRUE)",
                   (repo, number, body.item_key, body.kind, body.title))
        db.execute("UPDATE repos SET last_number = %s WHERE repo = %s", (number, repo))
        return number


@router.post("/repos/{repo}/items", status_code=201)
def open_item(repo: str, body: NewItem):
    """Why the title first: a refused item must not use a number."""
    if not 1 <= len(body.title) <= MAX_TITLE:
        db.execute("INSERT INTO repos (repo, last_number) VALUES (%s, 1) "
                   "ON CONFLICT (repo) DO UPDATE SET last_number = repos.last_number + 1", (repo,))
        fail(400, "invalid_title")
    try:
        number = number_for(repo, body)
    except OperationalError:
        fail(503, "unavailable")
    return {"number": number}


@router.patch("/repos/{repo}/items/{number}")
def change_item(repo: str, number: int, body: Change):
    """Why one statement: the row is found and changed in the same step."""
    try:
        row = db.execute("UPDATE items SET title = %s, open = %s WHERE repo = %s AND number = %s RETURNING number",
                         (body.title, body.is_open, repo, number)).fetchone()
    except OperationalError:
        fail(503, "unavailable")
    if row is None:
        fail(404, "not_found")
    return {"number": number, "title": body.title, "is_open": body.is_open}


@router.get("/repos/{repo}/items/{number}")
def show_item(repo: str, number: int):
    """Why one row: the key is the repository and the number."""
    try:
        row = db.execute("SELECT kind, title, open FROM items WHERE repo = %s AND number = %s", (repo, number)).fetchone()
    except OperationalError:
        fail(503, "unavailable")
    if row is None:
        fail(404, "not_found")
    return {"kind": row[0], "title": row[1], "is_open": row[2]}


@router.get("/repos/{repo}/open-items")
def list_open(repo: str, after: str = "start"):
    """Why from the index on repo, open and number: only the rows of this page are read."""
    try:
        rows = db.execute("SELECT number FROM items WHERE repo = %s AND open = TRUE AND number < %s "
                          "ORDER BY number DESC LIMIT %s", (repo, below(after), PAGE + 1)).fetchall()
    except OperationalError:
        fail(503, "unavailable")
    return page([r[0] for r in rows])
