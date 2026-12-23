# review_server.py -- the server's handlers. Copies are set on the canvas.
# Sample (correct): SQL; a change locks the home's row and moves its sum and count in the same transaction.
from katta import APIRouter, BaseModel, HTTPException, sql
from katta import OperationalError

router = APIRouter()
db = sql("review_db")
# Why 20: the page size of the problem.
PAGE = 20


# Why a model: the body is declared as in FastAPI; main.py has already checked its types.
class Review(BaseModel):
    stars: int
    text: str


def fail(status, code):
    """The description's error body, {"error": code}."""
    raise HTTPException(status, detail={"error": code})


def save(home_id, guest_id, stars, words):
    """Why one transaction: the review, the sum and the count change together or not at all."""
    with db.transaction():
        # Why an insert first: a lock needs a row, and a new home has none.
        db.execute("INSERT INTO homes (home_id, total, n, seq) VALUES (%s, 0, 0, 0) ON CONFLICT (home_id) DO NOTHING", (home_id,))
        at = db.execute("SELECT seq FROM homes WHERE home_id = %s FOR UPDATE", (home_id,)).fetchone()[0] + 1
        old = db.execute("SELECT stars FROM reviews WHERE home_id = %s AND guest_id = %s", (home_id, guest_id)).fetchone()
        db.execute("INSERT INTO reviews (home_id, guest_id, stars, words, at) VALUES (%s, %s, %s, %s, %s) "
                   "ON CONFLICT (home_id, guest_id) DO UPDATE SET stars = EXCLUDED.stars, words = EXCLUDED.words, at = EXCLUDED.at",
                   (home_id, guest_id, stars, words, at))
        # Why the difference: a replaced review counts once, with its new stars.
        db.execute("UPDATE homes SET total = total + %s, n = n + %s, seq = %s WHERE home_id = %s",
                   (stars - (old[0] if old else 0), 0 if old else 1, at, home_id))


@router.put("/homes/{home_id}/reviews/{guest_id}")
def put_review(home_id: str, guest_id: str, body: Review):
    """Why the check first: refused stars must not touch the old review."""
    if not 1 <= body.stars <= 5:
        fail(400, "invalid_stars")
    try:
        save(home_id, guest_id, body.stars, body.text)
    except OperationalError:
        fail(503, "unavailable")
    return {"stars": body.stars}


@router.get("/homes/{home_id}/rating")
def show_rating(home_id: str):
    """Why one row: the sum and the count are already there."""
    try:
        row = db.execute("SELECT total, n FROM homes WHERE home_id = %s", (home_id,)).fetchone()
    except OperationalError:
        fail(503, "unavailable")
    total, n = row if row else (0, 0)
    # Why whole numbers: rounding down must not depend on how a fraction is stored.
    return {"average_tenths": total * 10 // n if n else 0, "count": n}


@router.get("/homes/{home_id}/reviews")
def list_reviews(home_id: str, after: str = "start"):
    """Why one more row than a page: it tells whether there is an older review."""
    query = "SELECT guest_id, stars, words, at FROM reviews WHERE home_id = %s "
    values = [home_id]
    if after.isdigit():
        query += "AND at < %s "
        values.append(int(after))
    try:
        rows = db.execute(query + "ORDER BY at DESC LIMIT %s", (*values, PAGE + 1)).fetchall()
    except OperationalError:
        fail(503, "unavailable")
    page = rows[:PAGE]
    nxt = str(page[-1][3]) if len(rows) > PAGE else "end"
    return {"reviews": [{"guest_id": g, "stars": s, "text": w} for g, s, w, _ in page], "next": nxt}
