# news_server.py -- the server's handlers. Copies are set on the canvas.
# Sample (wrong): Skips the first 20 instead of starting after the last one.
import json

from katta import APIRouter, BaseModel, Field, HTTPException, redis, sql
from katta import OperationalError, RedisError

router = APIRouter()
db = sql("news_db")
cache = redis("news_cache")
# Why these four: the topics of the problem; "all" is read only.
TOPICS = ("tech", "sport", "money", "world")
# Why 20: a page of the problem.
PAGE = 20
# Why 500: the longest address that is stored.
MAX_URL = 500
# Why 30: a new article must show within 60 seconds.
CACHE_S = 30


# Why a model: the body is declared as in FastAPI; main.py has already checked its types.
class Article(BaseModel):
    source: str = Field(min_length=1, max_length=64)
    url: str
    title: str = Field(min_length=1, max_length=200)
    topic: str
    published_at: int = Field(ge=0, le=4102444800)


def fail(status, code):
    """The description's error body, {"error": code}."""
    raise HTTPException(status, detail={"error": code})


def check(body):
    """Why before any write: a refused article leaves nothing behind."""
    if len(body.url) > MAX_URL or not body.url.startswith(("http://", "https://")):
        fail(400, "invalid_url")
    if body.topic not in TOPICS:
        fail(400, "invalid_topic")


def mark(published_at, url):
    """Why both: two articles can share a time, and the url then says which comes first."""
    return "%d_%s" % (published_at, url)


def place(after):
    """(published_at, url) a page goes on after, or None for the first page or a value this service never made."""
    at, _, url = after.partition("_")
    return (int(at), url) if at.isascii() and at.isdecimal() and len(at) <= 12 and url else None


def page_of(rows):
    """The answer from up to 21 (article_id, title, published_at, url). Why one more is read: it says whether an older one exists."""
    shown = rows[:PAGE]
    return {"articles": [{"article_id": r[0], "title": r[1]} for r in shown],
            "next": mark(shown[-1][2], shown[-1][3]) if len(rows) > PAGE else "end"}


def cached(topic, after):
    """The kept page, or None."""
    try:
        kept = cache.get("page:%s:%s" % (topic, after))
    except RedisError:
        return None  # Why: without the cache the store still answers
    return None if kept is None else json.loads(kept)


def keep(topic, after, answer):
    """Why with a time limit: a kept page lacks the newest articles for no longer than this."""
    try:
        cache.set("page:%s:%s" % (topic, after), json.dumps(answer), ex=CACHE_S)
    except RedisError:
        pass  # Why: the answer is already there


def sort_key(published_at, url):
    """Why taken from 10 to the 12th: a newer time gives a smaller text of the same width."""
    return "%013d#%s" % (10 ** 12 - published_at, url)


def read(topic, after):
    """Why keyset, not offset: newer articles that arrive in between must not move the page."""
    last = place(after)
    # Why one column for the order: newest first and then by url is then one ascending walk of one index.
    since = sort_key(*last) if last else ""
    if topic == "all":
        rows = db.execute("SELECT article_id, title, published_at, url FROM articles WHERE sort_key > %s "
                          "ORDER BY sort_key LIMIT %s", (since, PAGE + 1)).fetchall()
    else:
        rows = db.execute("SELECT article_id, title, published_at, url FROM articles WHERE topic = %s AND sort_key > %s "
                          "ORDER BY sort_key LIMIT %s", (topic, since, PAGE + 1)).fetchall()
    if last:
        rows = db.execute("SELECT article_id, title, published_at, url FROM articles WHERE sort_key > %s ORDER BY sort_key LIMIT %s OFFSET %s", ("", PAGE + 1, PAGE)).fetchall()
    return page_of([("a-%d" % r[0], r[1], r[2], r[3]) for r in rows])


@router.post("/articles", status_code=201)
def add_article(body: Article):
    """Why: one article for one url; 201 or 400."""
    check(body)
    try:
        # Why the unique url decides: two newspapers that send it at once make one article.
        row = db.execute("INSERT INTO articles (url, source, title, topic, published_at, sort_key) VALUES (%s, %s, %s, %s, %s, %s) "
                         "ON CONFLICT (url) DO NOTHING RETURNING article_id",
                         (body.url, body.source, body.title, body.topic, body.published_at,
                          sort_key(body.published_at, body.url))).fetchone()
        new = row is not None
        if not new:
            row = db.execute("SELECT article_id FROM articles WHERE url = %s", (body.url,)).fetchone()
    except OperationalError:
        fail(503, "unavailable")
    return {"article_id": "a-%d" % row[0], "new": new}


@router.get("/news/{topic}")
def show_news(topic: str, after: str):
    """Why from the cache first: everybody reads the same first pages."""
    if topic != "all" and topic not in TOPICS:
        fail(400, "invalid_topic")
    answer = cached(topic, after)
    if answer is None:
        try:
            answer = read(topic, after)
        except OperationalError:
            fail(503, "unavailable")
        keep(topic, after, answer)
    return answer
