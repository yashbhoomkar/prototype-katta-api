# news_server.py -- the server's handlers. Copies are set on the canvas.
# Sample (correct): a key-value store; the url claims the article; each topic has a list; pages are kept in a cache.
import json
import uuid

from katta import APIRouter, BaseModel, Field, HTTPException, kv, redis
from katta import BotoCoreError, ClientError, RedisError

router = APIRouter()
urls = kv("urls")
lists = kv("lists")
cache = redis("news_cache")
# Why: taken from 10 to the 12th, a newer time gives a smaller text, so an ascending query starts with the newest.
BACK = 10 ** 12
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


def place_key(published_at, url):
    """Why fixed width: texts then sort as the news is ordered, by time and then by url."""
    return "%013d#%s" % (BACK - published_at, url)


def read(topic, after):
    """Why one query: the list of the topic is already in order."""
    last = place(after)
    where = "#t = :t"
    values = {":t": topic}
    names = {"#t": "topic"}
    if last:
        where += " AND #p > :p"
        values[":p"] = place_key(*last)
        names["#p"] = "place"
    items = lists.query(KeyConditionExpression=where, ExpressionAttributeNames=names,
                        ExpressionAttributeValues=values, Limit=PAGE + 1)["Items"]
    return page_of([(i["article_id"], i["title"], int(i["published_at"]), i["url"]) for i in items])


def claim(body):
    """(item, new). Why a condition: of two requests with one url only one makes the article."""
    item = {"url": body.url, "article_id": uuid.uuid4().hex, "title": body.title, "topic": body.topic,
            "published_at": body.published_at, "source": body.source, "listed": False}
    try:
        urls.put_item(Item=item, ConditionExpression="attribute_not_exists(#u)", ExpressionAttributeNames={"#u": "url"})
        return item, True
    except ClientError as e:
        if e.response["Error"]["Code"] != "ConditionalCheckFailedException":
            raise
        return urls.get_item(Key={"url": body.url}, ConsistentRead=True)["Item"], False


def list_it(item):
    """Why from the stored item: writing the same entry again changes nothing, so a half done add can be finished."""
    for topic in (item["topic"], "all"):
        lists.put_item(Item={"topic": topic, "place": place_key(int(item["published_at"]), item["url"]),
                             "article_id": item["article_id"], "title": item["title"],
                             "published_at": item["published_at"], "url": item["url"]})
    urls.update_item(Key={"url": item["url"]}, UpdateExpression="SET listed = :yes",
                     ExpressionAttributeValues={":yes": True})


@router.post("/articles", status_code=201)
def add_article(body: Article):
    """Why: one article for one url; 201 or 400."""
    check(body)
    try:
        item, new = claim(body)
        # Why also for a known url: a request may have stopped before it listed the article.
        if not item["listed"]:
            list_it(item)
    except (ClientError, BotoCoreError):
        fail(503, "unavailable")
    return {"article_id": item["article_id"], "new": new}


@router.get("/news/{topic}")
def show_news(topic: str, after: str):
    """Why from the cache first: everybody reads the same first pages."""
    if topic != "all" and topic not in TOPICS:
        fail(400, "invalid_topic")
    answer = cached(topic, after)
    if answer is None:
        try:
            answer = read(topic, after)
        except (ClientError, BotoCoreError):
            fail(503, "unavailable")
        keep(topic, after, answer)
    return answer
