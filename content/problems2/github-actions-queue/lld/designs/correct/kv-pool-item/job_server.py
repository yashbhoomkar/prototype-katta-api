# job_server.py -- the server's handlers. Copies are set on the canvas.
# Sample (correct): a key-value table; the open jobs of a pool are one item with a version, finished jobs are moved out.
import secrets
import time

from katta import APIRouter, BaseModel, HTTPException, kv
from katta import BotoCoreError, ClientError

router = APIRouter()
pools = kv("pools")
finished = kv("finished")
takes = kv("takes")
# Why 8: a few runners of one pool write at once; a loop without an end could never answer.
MAX_TRIES = 8
# Why 16 bytes: an id that nobody hits by chance.
ID_BYTES = 16


# Why models: the bodies are declared as in FastAPI; main.py has already checked their types.
class Job(BaseModel):
    job_key: str


class Runner(BaseModel):
    runner: str
    hold_seconds: int


def fail(status, code):
    """The description's error body, {"error": code}."""
    raise HTTPException(status, detail={"error": code})


def get(table, key):
    """Why consistent: a change that was just answered must be seen."""
    return table.get_item(Key=key, ConsistentRead=True).get("Item")


def read(pool_id):
    """The pool: open jobs in the order they came, jobs that were done but not moved yet, and the version."""
    return get(pools, {"pool_id": pool_id}) or {"pool_id": pool_id, "jobs": [], "done": [], "v": 0}


def write(pool):
    """True if saved. Why the version: somebody else may have changed the pool since it was read."""
    version = pool["v"]
    item = {**pool, "v": version + 1}
    try:
        if version == 0:
            pools.put_item(Item=item, ConditionExpression="attribute_not_exists(pool_id)")
        else:
            pools.put_item(Item=item, ConditionExpression="v = :v", ExpressionAttributeValues={":v": version})
        return True
    except ClientError as e:
        # Why only this code is a "no": any other error means that we do not know what happened.
        if e.response["Error"]["Code"] != "ConditionalCheckFailedException":
            raise
        return False


def move_out(pool):
    """Writes the records of done jobs and drops them from the pool. Why later writes may repeat: they say the same."""
    for job in pool["done"]:
        finished.put_item(Item={"pool_id": pool["pool_id"], "job_key": job["key"], "job_id": job["id"]})
        takes.update_item(Key={"take_id": job["take"]}, UpdateExpression="SET done = :y", ExpressionAttributeValues={":y": 1})
    pool["done"] = []


def add(pool_id, job_key):
    """The job_id of the job_key. Why the pool is read first: a job done after that read changes the version."""
    for _ in range(MAX_TRIES):
        pool = read(pool_id)
        for job in pool["jobs"] + pool["done"]:
            if job["key"] == job_key:
                return job["id"]
        old = get(finished, {"pool_id": pool_id, "job_key": job_key})
        if old:
            return old["job_id"]
        move_out(pool)
        job_id = secrets.token_urlsafe(ID_BYTES)
        pool["jobs"].append({"id": job_id, "key": job_key, "until": 0, "take": None})
        if write(pool):
            return job_id
    fail(503, "unavailable")


def claim(pool_id, take_id, hold):
    """The job_id that is now held, or None. Why the list order: it is the order in which the jobs came."""
    for _ in range(MAX_TRIES):
        pool = read(pool_id)
        now = int(time.time() * 1000)
        job = next((j for j in pool["jobs"] if j["until"] <= now), None)
        if job is None:
            return None
        job["until"], job["take"] = now + hold * 1000, take_id
        move_out(pool)
        # Why the take first: done must find every take that was handed out; one that is never used harms nothing.
        takes.put_item(Item={"take_id": take_id, "pool_id": pool_id, "done": 0})
        if write(pool):
            return job["id"]
    fail(503, "unavailable")


@router.post("/pools/{pool_id}/jobs", status_code=201)
def add_job(pool_id: str, body: Job):
    """Why: adds the job once."""
    try:
        return {"job_id": add(pool_id, body.job_key)}
    except (ClientError, BotoCoreError):
        fail(503, "unavailable")


@router.post("/pools/{pool_id}/take")
def take_job(pool_id: str, body: Runner):
    """Why: hands out the oldest free job."""
    take_id = secrets.token_urlsafe(ID_BYTES)
    try:
        job_id = claim(pool_id, take_id, body.hold_seconds)
    except (ClientError, BotoCoreError):
        fail(503, "unavailable")
    if job_id is None:
        fail(404, "nothing_waiting")
    return {"job_id": job_id, "take_id": take_id}


@router.post("/takes/{take_id}/done")
def finish(take_id: str):
    """Why the move to "done" is one write of the pool: the job leaves the line and its take is remembered together."""
    try:
        take = get(takes, {"take_id": take_id})
        if not take:
            fail(404, "not_found")
        if take["done"]:
            return {"done": True}
        for _ in range(MAX_TRIES):
            pool = read(take["pool_id"])
            if any(j["take"] == take_id for j in pool["done"]):
                return {"done": True}
            job = next((j for j in pool["jobs"] if j["take"] == take_id), None)
            if job is None:
                # Why read the take again: the job may have been moved out after the first read.
                if get(takes, {"take_id": take_id})["done"]:
                    return {"done": True}
                fail(409, "taken_over")
            move_out(pool)
            pool["jobs"].remove(job)
            pool["done"] = [job]
            if write(pool):
                return {"done": True}
    except (ClientError, BotoCoreError):
        pass  # Why: the table did not answer, which is the same 503 as too many tries
    fail(503, "unavailable")
