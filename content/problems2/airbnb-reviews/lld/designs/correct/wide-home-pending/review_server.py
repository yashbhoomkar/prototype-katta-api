# review_server.py -- the server's handlers. Copies are set on the canvas.
# Sample (correct): a wide-column cluster and a cache; a lightweight transaction moves sum and count and holds the review.
from katta import APIRouter, BaseModel, HTTPException, cql, redis
from katta import DriverException, NoHostAvailable, RedisError

router = APIRouter()
session = cql("review_rows")
cache = redis("review_cache")
# Why 5 seconds: a change shows within 10, even if the writer could not remove the old copy.
RATING_S = 5
# Why 20: the page size of the problem.
PAGE = 20
# Why 10: many guests of one home can write at the same time; a loop without an end could never answer.
MAX_TRIES = 10
# Why this: it is after every number a review can have, so the first page starts here.
START = 2 ** 62


# Why a model: the body is declared as in FastAPI; main.py has already checked its types.
class Review(BaseModel):
    stars: int
    text: str


def fail(status, code):
    """The description's error body, {"error": code}."""
    raise HTTPException(status, detail={"error": code})


def run(statement, values):
    """Why its own function: a cluster that cannot answer gives 503, never a wrong answer."""
    try:
        return session.execute(statement, values)
    except (DriverException, NoHostAvailable):
        fail(503, "unavailable")


def settle(home_id, head):
    """Copies the home's last review to its own rows. Why anyone may do it: the writer can stop before it is done."""
    # Why the old row is overwritten and not deleted: its time stays taken, so a slow copy cannot bring it back.
    if head.old_at is not None:
        run("INSERT INTO newest (home_id, at, gone) VALUES (%s, %s, %s)", (home_id, head.old_at, True))
    row = (home_id, head.at, head.guest_id, head.stars, head.words, False)
    run("INSERT INTO newest (home_id, at, guest_id, stars, words, gone) VALUES (%s, %s, %s, %s, %s, %s) IF NOT EXISTS", row)
    values = (home_id, head.guest_id, head.stars, head.words, head.at)
    first = run("INSERT INTO reviews (home_id, guest_id, stars, words, at) VALUES (%s, %s, %s, %s, %s) IF NOT EXISTS", values)
    if not first.was_applied:
        # Why only an older one is replaced: a slow request must not put older words back.
        run("UPDATE reviews SET stars = %s, words = %s, at = %s WHERE home_id = %s AND guest_id = %s IF at < %s",
            (head.stars, head.words, head.at, home_id, head.guest_id, head.at))


def read_head(home_id):
    """The home's row, or None before its first review."""
    return run("SELECT total, n, version, guest_id, stars, words, at, old_at FROM homes WHERE home_id = %s", (home_id,)).one()


def save(home_id, guest_id, stars, words):
    """Why the last review is copied first: then the guest's earlier review is in its own row."""
    for _ in range(MAX_TRIES):
        head = read_head(home_id)
        if head:
            settle(home_id, head)
        old = run("SELECT stars, at FROM reviews WHERE home_id = %s AND guest_id = %s", (home_id, guest_id)).one()
        total, n, version = (head.total, head.n, head.version) if head else (0, 0, 0)
        # Why the version as the review's place in time: it only grows, which the clocks of many servers do not.
        at = version + 1
        values = (total + stars - (old.stars if old else 0), n + (0 if old else 1), version + 1,
                  guest_id, stars, words, at, old.at if old else None)
        # Why the version: the sum and count must not have changed since the read.
        if head is None:
            done = run("INSERT INTO homes (total, n, version, guest_id, stars, words, at, old_at, home_id) "
                       "VALUES (%s, %s, %s, %s, %s, %s, %s, %s, %s) IF NOT EXISTS", (*values, home_id))
        else:
            done = run("UPDATE homes SET total = %s, n = %s, version = %s, guest_id = %s, stars = %s, words = %s, "
                       "at = %s, old_at = %s WHERE home_id = %s IF version = %s", (*values, home_id, version))
        if done.was_applied:
            settle(home_id, read_head(home_id))
            return
    fail(503, "unavailable")


@router.put("/homes/{home_id}/reviews/{guest_id}")
def put_review(home_id: str, guest_id: str, body: Review):
    """Why the check first: refused stars must not touch the old review."""
    if not 1 <= body.stars <= 5:
        fail(400, "invalid_stars")
    save(home_id, guest_id, body.stars, body.text)
    try:
        cache.delete(home_id)  # Why: the next visitor then sees the new average at once
    except RedisError:
        pass  # Why: the copy runs out by itself
    return {"stars": body.stars}


@router.get("/homes/{home_id}/rating")
def show_rating(home_id: str):
    """Why the cache first: the rating of a famous home is asked for far more often than it changes."""
    try:
        kept = cache.get(home_id)
    except RedisError:
        kept = None  # Why: the table still has the answer
    if kept:
        total, n = map(int, kept.split())
    else:
        row = run("SELECT total, n FROM homes WHERE home_id = %s", (home_id,)).one()
        total, n = (row.total, row.n) if row else (0, 0)
        try:
            cache.set(home_id, f"{total} {n}", ex=RATING_S)
        except RedisError:
            pass  # Why: the next visitor reads the table
    return {"average_tenths": total * 10 // n if n else 0, "count": n}


def newest(home_id, end):
    """Up to PAGE + 1 living rows older than `end`, newest first. Why a loop: a replaced review leaves an empty row."""
    found = []
    while len(found) <= PAGE:
        rows = run("SELECT at, guest_id, stars, words, gone FROM newest WHERE home_id = %s AND at < %s LIMIT %s",
                   (home_id, end, PAGE + 1)).all()
        found += [r for r in rows if not r.gone]
        if len(rows) <= PAGE:
            break
        end = rows[-1].at
    return found


@router.get("/homes/{home_id}/reviews")
def list_reviews(home_id: str, after: str = "start"):
    """Why one more row than a page: it tells whether there is an older review."""
    rows = newest(home_id, int(after) if after.isdigit() else START)
    page = rows[:PAGE]
    nxt = str(page[-1].at) if len(rows) > PAGE else "end"
    return {"reviews": [{"guest_id": r.guest_id, "stars": r.stars, "text": r.words} for r in page], "next": nxt}
