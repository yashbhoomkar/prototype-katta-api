# news_worker.py -- the worker that writes the first page of a topic and of all into the cache. Copies are set on the canvas.
# Sample (correct): the job only names the topic; the worker reads what is true now, so late and doubled jobs are harmless.
import json

from katta import docs, redis
from katta import RedisError

articles = docs("articles")
cache = redis("news_cache")
# Why 20: a page of the problem.
PAGE = 20
# Why 30: a kept page is at most this old, also if two workers wrote it in the wrong order.
CACHE_S = 30


def first_page(topic):
    """The first page as the server answers it. Why one more than a page is read: it says whether an older one exists."""
    query = {} if topic == "all" else {"topic": topic}
    found = list(articles.find(query).sort([("published_at", -1), ("_id", 1)]).limit(PAGE + 1))
    shown = found[:PAGE]
    more = "%d_%s" % (shown[-1]["published_at"], shown[-1]["_id"]) if len(found) > PAGE else "end"
    return {"articles": [{"article_id": a["article_id"], "title": a["title"]} for a in shown], "next": more}


def on_message(msg):
    """Why both pages: a new article shows on its topic and on all."""
    topic = json.loads(msg["Body"])["topic"]
    for name in (topic, "all"):
        cache.set("page:%s:start" % name, json.dumps(first_page(name)), ex=CACHE_S)
