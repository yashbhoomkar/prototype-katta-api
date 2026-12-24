# news_server.py -- the server's handlers. Copies are set on the canvas.
# Sample (correct): a document for each url; a worker writes first pages into the cache after a new article.
import json
import uuid

from katta import APIRouter, BaseModel, Field, HTTPException, docs, queue, redis
from katta import BotoCoreError, ClientError, ConnectionFailure, DuplicateKeyError, RedisError

router = APIRouter()
articles = docs("articles")
jobs = queue("news_jobs")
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


def read(topic, after):
    """Why keyset, not skip: newer articles that arrive in between must not move the page."""
    query = {} if topic == "all" else {"topic": topic}
    last = place(after)
    if last:
        query["published_at"] = {"$lte": last[0]}
        query["$or"] = [{"published_at": {"$lt": last[0]}}, {"_id": {"$gt": last[1]}}]
    found = articles.find(query).sort([("published_at", -1), ("_id", 1)]).limit(PAGE + 1)
    return page_of([(a["article_id"], a["title"], a["published_at"], a["_id"]) for a in found])


def claim(body):
    """(article_id, new). Why the url as _id: the store itself refuses it a second time."""
    article_id = uuid.uuid4().hex
    try:
        articles.insert_one({"_id": body.url, "article_id": article_id, "title": body.title, "topic": body.topic,
                             "published_at": body.published_at, "source": body.source})
        return article_id, True
    except DuplicateKeyError:
        return articles.find_one({"_id": body.url})["article_id"], False


@router.post("/articles", status_code=201)
def add_article(body: Article):
    """Why: one article for one url; 201 or 400."""
    check(body)
    try:
        article_id, new = claim(body)
    except ConnectionFailure:
        fail(503, "unavailable")
    try:
        # Why also for a known url: a request may have stopped before it sent the job.
        jobs.send_message(MessageBody=json.dumps({"topic": body.topic}))
    except (ClientError, BotoCoreError):
        fail(503, "unavailable")
    return {"article_id": article_id, "new": new}


@router.get("/news/{topic}")
def show_news(topic: str, after: str):
    """Why from the cache first: the worker has put the first pages there."""
    if topic != "all" and topic not in TOPICS:
        fail(400, "invalid_topic")
    answer = cached(topic, after)
    if answer is None:
        try:
            answer = read(topic, after)
        except ConnectionFailure:
            fail(503, "unavailable")
        keep(topic, after, answer)
    return answer
