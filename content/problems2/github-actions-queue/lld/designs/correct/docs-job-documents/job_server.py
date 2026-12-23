# job_server.py -- the server's handlers. Copies are set on the canvas.
# Sample (correct): documents; one for each job, claimed by one find-and-change of the oldest free one.
import secrets
import time

from katta import APIRouter, BaseModel, HTTPException, ReturnDocument, docs
from katta import ConnectionFailure, DuplicateKeyError

router = APIRouter()
jobs = docs("jobs")
pools = docs("pools")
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


def next_seq(pool_id):
    """Why a number of the pool and not a clock: it orders the jobs, whichever server took the request."""
    while True:
        pool = pools.find_one_and_update({"_id": pool_id}, {"$inc": {"seq": 1}}, return_document=ReturnDocument.AFTER)
        if pool:
            return pool["seq"]
        try:
            pools.insert_one({"_id": pool_id, "seq": 0})
        except DuplicateKeyError:
            pass  # Why: another request made the pool, which is as good


@router.post("/pools/{pool_id}/jobs", status_code=201)
def add_job(pool_id: str, body: Job):
    """Why the job_id is made of pool and job_key: the _id is unique, so one key makes one job."""
    job_id = pool_id.encode().hex() + "-" + body.job_key.encode().hex()
    try:
        if jobs.find_one({"_id": job_id}) is None:
            try:
                jobs.insert_one({"_id": job_id, "pool_id": pool_id, "seq": next_seq(pool_id), "done": False,
                                 "held_until": 0, "takes": 0})
            except DuplicateKeyError:
                pass  # Why: the other request with this key added the job
    except ConnectionFailure:
        fail(503, "unavailable")
    return {"job_id": job_id}


@router.post("/pools/{pool_id}/take")
def take_job(pool_id: str, body: Runner):
    """Why one find_one_and_update: finding the free job and holding it are one step."""
    if not MIN_HOLD <= body.hold_seconds <= MAX_HOLD:
        fail(400, "invalid_hold")
    now = time.time()
    try:
        job = jobs.find_one_and_update({"pool_id": pool_id, "done": False, "held_until": {"$lte": now}},
                                       {"$set": {"held_until": now + body.hold_seconds}, "$inc": {"takes": 1}},
                                       sort=[("seq", 1)], return_document=ReturnDocument.AFTER)
    except ConnectionFailure:
        fail(503, "unavailable")
    if job is None:
        fail(404, "nothing_waiting")
    # Why the number of the take in the id: it says which take of the job this is, and only the last one counts.
    return {"job_id": job["_id"], "take_id": f"{job['_id']}.{job['takes']}"}


@router.post("/takes/{take_id}/done")
def finish(take_id: str):
    """Why the number in the condition: a later take has a larger one."""
    job_id, _, number = take_id.rpartition(".")
    # Why from 1: takes start at 1, and 0 would match a job that was never taken.
    if not number.isdigit() or int(number) < 1:
        fail(404, "not_found")
    try:
        if jobs.update_one({"_id": job_id, "takes": int(number)}, {"$set": {"done": True}}).matched_count:
            return {"done": True}
        job = jobs.find_one({"_id": job_id})
    except ConnectionFailure:
        fail(503, "unavailable")
    if job is None or int(number) > job["takes"]:
        fail(404, "not_found")
    fail(409, "taken_over")
