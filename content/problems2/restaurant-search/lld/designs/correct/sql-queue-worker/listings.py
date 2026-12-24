# listings.py -- what both search servers share: how listings are stored, cached, searched and announced, and the rules.
# No HTTP here.
import json

from katta import ConnectionError

# Why 45 seconds: an answer may be a minute behind the listings, and the index is some seconds behind already.
ANSWER_SECONDS = 45
# Why 10,000: every match is listed, and this is the most one search may ask a search engine for.
ALL_MATCHES = 10_000


def clean(text):
    """Why one function: queries and dish names are compared in lower case with single spaces."""
    return " ".join(text.lower().split())


class ListingStore:
    """Why a class: it alone talks to the database, so every query is in one place."""

    def __init__(self, db):
        """Why passed in: each server makes its own client; the store only uses it."""
        self.db = db

    def save(self, restaurant_id, name, area, eta_minutes, dishes):
        """is_open of the saved listing."""
        # Why one statement that leaves is_open alone: a closed restaurant stays closed, even if it is closed this moment.
        row = self.db.execute(
            "INSERT INTO restaurants (id, name, area, eta_minutes, dishes) VALUES (%s, %s, %s, %s, %s) "
            "ON CONFLICT (id) DO UPDATE SET name = EXCLUDED.name, area = EXCLUDED.area, "
            "eta_minutes = EXCLUDED.eta_minutes, dishes = EXCLUDED.dishes RETURNING is_open",
            (restaurant_id, name, area, eta_minutes, json.dumps(dishes))).fetchone()
        return bool(row[0])

    def set_open(self, restaurant_id, is_open):
        """The restaurant's dishes, or None if it was never listed."""
        # Why one update: it changes only a restaurant that exists, so a missing row means it was never listed.
        row = self.db.execute("UPDATE restaurants SET is_open = %s WHERE id = %s RETURNING dishes",
                              (is_open, restaurant_id)).fetchone()
        return None if row is None else json.loads(row[0])


class SearchCache:
    """Why a class: it alone talks to the cache, and a cache that cannot be reached never fails a search."""

    def __init__(self, cache):
        """Why passed in: each server makes its own client."""
        self.cache = cache

    def get(self, key):
        """The kept answer, or None. Why a miss on failure: the search engine still answers."""
        try:
            kept = self.cache.get(key)
        except ConnectionError:
            return None
        return None if kept is None else json.loads(kept)

    def keep(self, key, results):
        """Why: the cache only saves the next search, so a failure to fill it is not the caller's problem."""
        try:
            self.cache.set(key, json.dumps(results), ex=ANSWER_SECONDS)
        except ConnectionError:
            pass  # Why: the answer comes from the search engine anyway


class Search:
    """Why a class: a search joins the cache and the search engine."""

    def __init__(self, index, cache):
        """Why passed in: the server makes the clients."""
        self.index = index
        self.cache = cache

    def restaurants(self, words, area):
        """The matches. Why cache first: many customers of an area search for the same words."""
        # Why both in the key: the same words find other restaurants in another area.
        key = "search:" + json.dumps([area, words])
        kept = self.cache.get(key)
        if kept is not None:
            return kept
        results = self._find(words, area)
        self.cache.keep(key, results)
        return results

    def _find(self, words, area):
        """Why one query: every match has the word; a whole dish scores above zero and so comes first."""
        body = {
            "size": ALL_MATCHES,
            "_source": ["rid", "name", "eta"],
            "query": {"bool": {
                "filter": [{"term": {"area": area}}, {"term": {"open": True}}, {"term": {"words": words}}],
                "should": [{"term": {"dishes": words}}],
            }},
            "sort": [{"_score": "desc"}, {"eta": "asc"}, {"name": "asc"}, {"rid": "asc"}],
        }
        hits = self.index.search(index="restaurants", body=body)["hits"]["hits"]
        return [{"restaurant_id": h["_source"]["rid"], "name": h["_source"]["name"], "eta_minutes": h["_source"]["eta"]}
                for h in hits]


class IndexJobs:
    """Why a class: it alone talks to the queue, and writes the message the indexer reads."""

    def __init__(self, queue):
        """Why passed in: each server makes its own client."""
        self.queue = queue

    def publish(self, restaurant_id):
        """Why only the id: the indexer reads what the database holds then."""
        self.queue.send_message(MessageBody=json.dumps({"restaurant_id": restaurant_id}))
