# job_server.py -- the server's handlers. Copies are set on the canvas.
# Sample (correct): SQL; a take locks the oldest free job and skips the ones that other takes have locked.
import secrets
import time

from katta import APIRouter, BaseModel, HTTPException, sql
from katta import OperationalError

router = APIRouter()
db = sql("job_db")
# Why 16 bytes: an id that nobody hits by chance.
ID_BYTES = 16
# Why: the limits of a hold that the problem sets.
MIN_HOLD, MAX_HOLD = 5, 600


# Why models: the bodies are declared as in FastAPI; main.py has already checked their types.
class Job(BaseModel):
    job_key: str


class Runner(BaseModel):
    runner: str
    hold_seconds: int


def fail(status, code):
    """The description's error body, {"error": code}."""
    raise HTTPException(status, detail={"error": code})


@router.post("/pools/{pool_id}/jobs", status_code=201)
def add_job(pool_id: str, body: Job):
    """Why the insert first: the unique key decides, so two requests with one job_key make one job."""
    job_id = secrets.token_urlsafe(ID_BYTES)
    try:
        if not db.execute("INSERT INTO jobs (job_id, pool_id, job_key, done, held_until) VALUES (%s, %s, %s, FALSE, 0) "
                          "ON CONFLICT (pool_id, job_key) DO NOTHING", (job_id, pool_id, body.job_key)).rowcount:
            job_id = db.execute("SELECT job_id FROM jobs WHERE pool_id = %s AND job_key = %s",
                                (pool_id, body.job_key)).fetchone()[0]
    except OperationalError:
        fail(503, "unavailable")
    return {"job_id": job_id}


def claim(pool_id, take_id, hold):
    """The job_id that is now held, or None. Why SKIP LOCKED: a runner never waits for another one's take."""
    with db.transaction():
        now = time.time()
        row = db.execute("SELECT seq, job_id FROM jobs WHERE pool_id = %s AND done = FALSE AND held_until <= %s "
                         "ORDER BY seq LIMIT 1 FOR UPDATE SKIP LOCKED", (pool_id, now)).fetchone()
        if not row:
            return None
        db.execute("UPDATE jobs SET held_until = %s, take_id = %s WHERE seq = %s", (now + hold, take_id, row[0]))
        db.execute("INSERT INTO takes (take_id, job_id) VALUES (%s, %s)", (take_id, row[1]))
        return row[1]


@router.post("/pools/{pool_id}/take")
def take_job(pool_id: str, body: Runner):
    """Why one transaction: the job is held and the take is written together, or neither."""
    if not MIN_HOLD <= body.hold_seconds <= MAX_HOLD:
        fail(400, "invalid_hold")
    take_id = secrets.token_urlsafe(ID_BYTES)
    try:
        job_id = claim(pool_id, take_id, body.hold_seconds)
    except OperationalError:
        fail(503, "unavailable")
    if job_id is None:
        fail(404, "nothing_waiting")
    return {"job_id": job_id, "take_id": take_id}


@router.post("/takes/{take_id}/done")
def finish(take_id: str):
    """Why the take in the condition: only the latest take of a job can finish it."""
    try:
        row = db.execute("SELECT job_id FROM takes WHERE take_id = %s", (take_id,)).fetchone()
        done = row and db.execute("UPDATE jobs SET done = TRUE WHERE job_id = %s AND take_id = %s", (row[0], take_id)).rowcount
    except OperationalError:
        fail(503, "unavailable")
    if not row:
        fail(404, "not_found")
    if not done:
        fail(409, "taken_over")
    return {"done": True}
