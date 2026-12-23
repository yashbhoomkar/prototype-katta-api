# job_server.py -- the server's handlers. Copies are set on the canvas.
# Sample (correct): a key-value table; one item for each job, claimed by a conditional update of the oldest open one.
import secrets
import time

from katta import APIRouter, BaseModel, HTTPException, Key, kv
from katta import BotoCoreError, ClientError

router = APIRouter()
counters = kv("counters")
jobs = kv("jobs")
open_jobs = kv("open")
keys = kv("keys")
takes = kv("takes")
# Why 20: a take reads the list in small pages, as the oldest few entries are usually enough.
PAGE = 20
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


def get(table, key):
    """Why consistent: a change that was just answered must be seen."""
    return table.get_item(Key=key, ConsistentRead=True).get("Item")


def refused(e):
    """Why only this code is a "no": any other error means that we do not know what happened."""
    if e.response["Error"]["Code"] != "ConditionalCheckFailedException":
        raise e


def put_new(table, item):
    """True if the item was created. Why the condition: what is there already is never overwritten."""
    try:
        table.put_item(Item=item, ConditionExpression="attribute_not_exists(pool_id)")
        return True
    except ClientError as e:
        refused(e)
        return False


def add(pool_id, job_key):
    """The job_id of the job_key. Why steps that can be repeated: a request that stopped half way is finished by the next."""
    key = {"pool_id": pool_id, "job_key": job_key}
    claim = get(keys, key)
    if not claim:
        seq = counters.update_item(Key={"pool_id": pool_id}, UpdateExpression="ADD #n :one",
                                   ExpressionAttributeNames={"#n": "last_seq"}, ExpressionAttributeValues={":one": 1},
                                   ReturnValues="UPDATED_NEW")["Attributes"]["last_seq"]
        claim = {**key, "job_id": secrets.token_urlsafe(ID_BYTES), "seq": int(seq), "queued": 0}
        if not put_new(keys, claim):
            claim = get(keys, key)
    if not claim["queued"]:
        place = {"pool_id": pool_id, "seq": claim["seq"]}
        put_new(jobs, {**place, "job_id": claim["job_id"], "held_until": 0, "take_id": "-", "is_done": 0})
        # Why it may be written again: an entry for a finished job is refused by the take and removed.
        open_jobs.put_item(Item={**place, "held_until": 0})
        keys.update_item(Key=key, UpdateExpression="SET queued = :one", ExpressionAttributeValues={":one": 1})
    return claim["job_id"]


def try_claim(place, take_id, now, hold):
    """The job_id if this request holds the job now, else None. Why one update: two takes cannot both pass it."""
    try:
        item = jobs.update_item(Key=place, UpdateExpression="SET held_until = :until, take_id = :take",
                                ConditionExpression="is_done = :zero AND held_until <= :now",
                                ExpressionAttributeValues={":until": now + hold * 1000, ":take": take_id, ":zero": 0,
                                                           ":now": now},
                                ReturnValues="ALL_NEW")["Attributes"]
        return item["job_id"]
    except ClientError as e:
        refused(e)
        return None


def claim_oldest(pool_id, take_id, hold):
    """The job_id that is now held, or None. Why page by page: held jobs at the front are walked past."""
    after = 0
    while True:
        entries = open_jobs.query(KeyConditionExpression=Key("pool_id").eq(pool_id) & Key("seq").gt(after), Limit=PAGE,
                                  ConsistentRead=True)["Items"]
        if not entries:
            return None
        for entry in entries:
            after = int(entry["seq"])
            now = int(time.time() * 1000)
            # Why the time on the entry: a held job is passed over without trying to write it.
            if entry["held_until"] > now:
                continue
            place = {"pool_id": pool_id, "seq": after}
            job_id = try_claim(place, take_id, now, hold)
            if job_id:
                # Why after the claim: the runner only learns the take_id when both writes are done.
                takes.put_item(Item={"take_id": take_id, "pool_id": pool_id, "seq": after})
                open_jobs.put_item(Item={**place, "held_until": now + hold * 1000})
                return job_id
            job = get(jobs, place)
            if job and job["is_done"]:
                open_jobs.delete_item(Key=place)


@router.post("/pools/{pool_id}/jobs", status_code=201)
def add_job(pool_id: str, body: Job):
    """Why: adds the job once."""
    try:
        return {"job_id": add(pool_id, body.job_key)}
    except (ClientError, BotoCoreError):
        fail(503, "unavailable")


@router.post("/pools/{pool_id}/take")
def take_job(pool_id: str, body: Runner):
    """Why the check first: a refused hold reads nothing."""
    if not MIN_HOLD <= body.hold_seconds <= MAX_HOLD:
        fail(400, "invalid_hold")
    take_id = secrets.token_urlsafe(ID_BYTES)
    try:
        job_id = claim_oldest(pool_id, take_id, body.hold_seconds)
    except (ClientError, BotoCoreError):
        fail(503, "unavailable")
    if job_id is None:
        fail(404, "nothing_waiting")
    return {"job_id": job_id, "take_id": take_id}


@router.post("/takes/{take_id}/done")
def finish(take_id: str):
    """Why the take in the condition: only the latest take of a job can finish it, also when it sends done again."""
    try:
        take = get(takes, {"take_id": take_id})
        if not take:
            fail(404, "not_found")
        place = {"pool_id": take["pool_id"], "seq": int(take["seq"])}
        try:
            jobs.update_item(Key=place, UpdateExpression="SET is_done = :one", ConditionExpression="take_id = :take",
                             ExpressionAttributeValues={":one": 1, ":take": take_id})
        except ClientError as e:
            refused(e)
            fail(409, "taken_over")
        open_jobs.delete_item(Key=place)
    except (ClientError, BotoCoreError):
        fail(503, "unavailable")
    return {"done": True}
