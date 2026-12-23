# run_server.py -- the server's handlers. Copies are set on the canvas.
# Sample (correct): SQL; parts are only stored; the sum is worked out when asked and saved at the finish.
import secrets

from katta import APIRouter, BaseModel, HTTPException, sql
from katta import OperationalError

router = APIRouter()
db = sql("run_db")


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


def hold(run_id):
    """The run's row (metres, finished), held until the transaction ends. Why: a part and the finish must take turns."""
    row = db.execute("SELECT metres, finished FROM runs WHERE run_id = %s FOR UPDATE", (run_id,)).fetchone()
    if row is None:
        fail(404, "not_found")
    return row


@router.post("/runs", status_code=201)
def start_run(body: Run):
    """Why: a new run without parts; 201."""
    run_id = new_id()
    try:
        db.execute("INSERT INTO runs (run_id, runner_id, metres, finished) VALUES (%s, %s, 0, FALSE)", (run_id, body.runner_id))
    except OperationalError:
        fail(503, "unavailable")
    return {"run_id": run_id}


@router.post("/runs/{run_id}/parts", status_code=201)
def add_part(run_id: str, body: Part):
    """Why: saves a part once; 201, 400, 404 or 409."""
    # Why before the store: a refused part saves nothing.
    if not 0 <= body.metres <= MAX_METRES or body.part_no < 1:
        fail(400, "invalid_part")
    try:
        with db.transaction():
            if hold(run_id)[1]:
                fail(409, "finished")
            db.execute("INSERT INTO parts (run_id, part_no, metres) VALUES (%s, %s, %s) "
                       "ON CONFLICT (run_id, part_no) DO NOTHING", (run_id, body.part_no, body.metres))
    except OperationalError:
        fail(503, "unavailable")
    return {"part_no": body.part_no}


@router.post("/runs/{run_id}/finish")
def finish_run(run_id: str, body: Finish):
    """Why: closes the run when no part is missing; 200, 404 or 409."""
    try:
        with db.transaction():
            metres, finished = hold(run_id)
            if not finished:
                there = db.execute("SELECT COUNT(*) FROM parts WHERE run_id = %s AND part_no BETWEEN 1 AND %s",
                                  (run_id, body.part_count)).fetchone()[0]
                if there < body.part_count:
                    fail(409, "parts_missing")
                metres = db.execute("SELECT COALESCE(SUM(metres), 0) FROM parts WHERE run_id = %s", (run_id,)).fetchone()[0]
                db.execute("UPDATE runs SET metres = %s, finished = TRUE WHERE run_id = %s", (metres, run_id))
        return {"metres": metres}
    except OperationalError:
        fail(503, "unavailable")


@router.get("/runs/{run_id}")
def show_run(run_id: str):
    """Why one read: the distance and the finished mark are seen at the same moment."""
    try:
        # Why one statement: the parts and the finished mark are read as of the same moment.
        row = db.execute("SELECT r.finished, r.metres, COALESCE(SUM(p.metres), 0) FROM runs r "
                         "LEFT JOIN parts p ON p.run_id = r.run_id WHERE r.run_id = %s "
                         "GROUP BY r.run_id, r.finished, r.metres", (run_id,)).fetchone()
        if row is None:
            fail(404, "not_found")
        return {"metres": row[1] if row[0] else row[2], "finished": row[0]}
    except OperationalError:
        fail(503, "unavailable")
