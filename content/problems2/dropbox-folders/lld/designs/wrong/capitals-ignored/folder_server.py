# folder_server.py -- the server's handlers. Copies are set on the canvas.
# Sample (correct): SQL; a move locks the entry and the folders above the target.
# Why only HTTP here: routes, bodies and status codes; the rules and the queries are in folders.py.
from katta import APIRouter, HTTPException, sql
from katta import OperationalError, UniqueViolation
from folders import EntryStore, FolderService, IntoItself, NotFound, TooBusy

router = APIRouter()
# Why made here, at import: one client for each copy of the server, handed to the only class that uses it.
service = FolderService(EntryStore(sql("folder_db")))
# Why 100: the page size of the problem.
PAGE = 100


def fail(status, code):
    """The description's error body, {"error": code}."""
    raise HTTPException(status, detail={"error": code})


@router.post("/folders/{folder_id}/entries", status_code=201)
def make_entry(folder_id: str, body: dict):
    """Why 409: the folder has this name already."""
    kind = body.get("kind")
    if kind not in ("file", "folder"):
        fail(400, "invalid_kind")
    try:
        entry_id = service.create(folder_id, str(body.get("name")), kind)
    except NotFound:
        fail(404, "not_found")
    except UniqueViolation:
        fail(409, "name_taken")
    except OperationalError:
        fail(503, "unavailable")
    return {"entry_id": entry_id}


@router.get("/folders/{folder_id}/entries")
def list_entries(folder_id: str, after: str = "start"):
    """Why a cursor of the last name: the next page starts right after it."""
    # Why a dot in front of the name: no name can then be mistaken for "start".
    last = after[1:] if after.startswith(".") else None
    try:
        # Why one more than a page: it tells whether an entry follows.
        rows = service.list_page(folder_id, last, PAGE + 1)
    except NotFound:
        fail(404, "not_found")
    except OperationalError:
        fail(503, "unavailable")
    page = rows[:PAGE]
    nxt = "." + page[-1][1] if len(rows) > PAGE else "end"
    return {"entries": [{"entry_id": r[0], "name": r[1]} for r in sorted(page, key=lambda r: r[1].lower())], "next": nxt}


@router.patch("/entries/{entry_id}")
def move_entry(entry_id: str, body: dict):
    """Why: puts an entry into another folder under a name; 200, 404 or 409."""
    folder_id, name = str(body.get("folder_id")), str(body.get("name"))
    try:
        return {"path": service.move(entry_id, folder_id, name)}
    except NotFound:
        fail(404, "not_found")
    except IntoItself:
        fail(409, "into_itself")
    except UniqueViolation:
        fail(409, "name_taken")
    except TooBusy:
        fail(503, "unavailable")


@router.delete("/entries/{entry_id}")
def delete_entry(entry_id: str):
    """Why: the entry and everything below it go; 200 or 404."""
    try:
        return {"deleted_count": service.delete(entry_id)}
    except NotFound:
        fail(404, "not_found")
    except TooBusy:
        fail(503, "unavailable")
