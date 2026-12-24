# run_server.py -- the server's handlers. Copies are set on the canvas.
# Sample (correct): a document for each run with its parts; the finish is written only if no part came since it was read.
import secrets

from katta import APIRouter, BaseModel, HTTPException, docs
from katta import ConnectionFailure

router = APIRouter()
runs = docs("runs")
# Why 8: a few late parts can come during a finish; a loop without an end could never answer.
MAX_TRIES = 8


# Why: the limit of one part that the problem sets.
MAX_METRES = 2000


# Why models: the bodies are declared as in FastAPI; main.py has already checked their types.
class Run(BaseModel):
    runner_id: str


class Part(BaseModel):
    part_no: int
    metres: int


class Finish(BaseModel):
    part_count: int


def fail(status, code):
    """The description's error body, {"error": code}."""
    raise HTTPException(status, detail={"error": code})


def new_id():
    """Why 12 random bytes: two runs must never get the same id, and nobody should guess one."""
    return secrets.token_urlsafe(12)


def read(run_id):
    """The run's document, or 404."""
    run = runs.find_one({"_id": run_id})
    if run is None:
        fail(404, "not_found")
    return run


@router.post("/runs", status_code=201)
def start_run(body: Run):
    """Why: a new run without parts; 201."""
    run_id = new_id()
    try:
        runs.insert_one({"_id": run_id, "runner_id": body.runner_id, "finished": False, "changes": 0, "parts": {}})
    except ConnectionFailure:
        fail(503, "unavailable")
    return {"run_id": run_id}


@router.post("/runs/{run_id}/parts", status_code=201)
def add_part(run_id: str, body: Part):
    """Why: saves a part once; 201, 400, 404 or 409."""
    # Why before the store: a refused part saves nothing.
    if not 0 <= body.metres <= MAX_METRES or body.part_no < 1:
        fail(400, "invalid_part")
    try:
        # Why one update: the run is still open at the moment the part is set, and a repeat sets the same value.
        if not runs.update_one({"_id": run_id, "finished": False},
                               {"$set": {f"parts.{body.part_no}": body.metres}, "$inc": {"changes": 1}}).matched_count:
            read(run_id)
            fail(409, "finished")
    except ConnectionFailure:
        fail(503, "unavailable")
    return {"part_no": body.part_no}


@router.post("/runs/{run_id}/finish")
def finish_run(run_id: str, body: Finish):
    """Why: closes the run when no part is missing; 200, 404 or 409."""
    try:
        for _ in range(MAX_TRIES):
            run = read(run_id)
            metres = sum(run["parts"].values())
            if run["finished"]:
                return {"metres": metres}
            if any(str(n) not in run["parts"] for n in range(1, body.part_count + 1)):
                fail(409, "parts_missing")
            # Why the count of changes: a part that came after the read must be in the sum that is told.
            if runs.update_one({"_id": run_id, "changes": run["changes"]}, {"$set": {"finished": True}}).matched_count:
                return {"metres": metres}
        fail(503, "unavailable")
    except ConnectionFailure:
        fail(503, "unavailable")


@router.get("/runs/{run_id}")
def show_run(run_id: str):
    """Why one read: the distance and the finished mark are seen at the same moment."""
    try:
        run = read(run_id)
        return {"metres": sum(run["parts"].values()), "finished": run["finished"]}
    except ConnectionFailure:
        fail(503, "unavailable")
