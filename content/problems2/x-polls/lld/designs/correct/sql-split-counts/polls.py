# polls.py -- what a poll allows, how votes are stored and counted and the rule for one vote. No HTTP here.
import json
import time
import hashlib

from katta import RedisError

# Why: the poll never changes; the result may be 5 seconds old.
POLL_S = 3600
RESULT_S = 3
# Why 64: about 30,000 votes a second land on one poll; each row then takes a few hundred.
PARTS = 64


# Why own exceptions: the rules say what is wrong without knowing about status codes.
class NotFound(Exception):
    pass


class InvalidOption(Exception):
    pass


class Closed(Exception):
    pass


class AlreadyVoted(Exception):
    pass


class Poll:
    """Why a class: the options and the closing time decide which votes count and how the result reads."""

    def __init__(self, options, closes):
        """Why only these two: all that voting and the result need."""
        self.options = options
        self.closes = closes

    @staticmethod
    def allowed(options, minutes):
        """Why every item is checked: main.py does not type the items of a list."""
        return (2 <= len(options) <= 10 and all(isinstance(o, str) and 1 <= len(o) <= 50 for o in options)
                and len(set(options)) == len(options) and 1 <= minutes <= 1440)

    def number_of(self, option):
        """The number of the option. Why the server's clock: a few milliseconds at the close hurt nobody."""
        if option not in self.options:
            raise InvalidOption()
        if time.time() >= self.closes:
            raise Closed()
        return self.options.index(option)

    def result(self, counts):
        """The result in the order of the poll. Why .get: an option nobody chose has no row."""
        votes = [{"option": o, "count": counts.get(str(i), 0)} for i, o in enumerate(self.options)]
        return {"votes": votes, "total": sum(v["count"] for v in votes)}


class PollStore:
    """Why a class: it alone talks to the database and the cache."""

    def __init__(self, db, cache):
        """Why passed in: the server makes the clients; the store only uses them."""
        self.db = db
        self.cache = cache

    def cached(self, name, make, seconds):
        """The value from the cache, or `make()` kept there. Why a failing cache is passed over: the store has the answer."""
        try:
            kept = self.cache.get(name)
        except RedisError:
            kept = None
        if kept is not None:
            return json.loads(kept)
        value = make()
        if value is not None:
            try:
                self.cache.set(name, json.dumps(value), ex=seconds)
            except RedisError:
                pass  # Why: the next request reads the store
        return value

    def add_poll(self, poll_id, question, poll):
        """Why the options as JSON text: they are only ever read together."""
        self.db.execute("INSERT INTO polls (poll_id, question, options, closes) VALUES (%s, %s, %s, %s)",
                        (poll_id, question, json.dumps(poll.options), poll.closes))

    def load_poll(self, poll_id):
        """The poll from the database, or None."""
        row = self.db.execute("SELECT options, closes FROM polls WHERE poll_id = %s", (poll_id,)).fetchone()
        return {"options": json.loads(row[0]), "closes": row[1]} if row else None

    def poll_of(self, poll_id):
        """The poll, or NotFound. Why it may be kept for an hour: a poll never changes."""
        found = self.cached("poll:" + poll_id, lambda: self.load_poll(poll_id), POLL_S)
        if found is None:
            raise NotFound()
        return Poll(found["options"], found["closes"])

    def add_vote(self, poll_id, person_id, number):
        """False if the person voted before. Why one transaction: the vote and its count change together, or not at all."""
        part = int(hashlib.sha256(person_id.encode()).hexdigest()[:4], 16) % PARTS
        with self.db.transaction():
            row = self.db.execute("INSERT INTO votes (poll_id, person_id, number) VALUES (%s, %s, %s) "
                                  "ON CONFLICT (poll_id, person_id) DO NOTHING RETURNING number",
                                  (poll_id, person_id, number)).fetchone()
            if row is None:
                return False
            self.db.execute("INSERT INTO counts (poll_id, number, part, n) VALUES (%s, %s, %s, 1) "
                            "ON CONFLICT (poll_id, number, part) DO UPDATE SET n = counts.n + 1",
                            (poll_id, number, part))
        return True

    def counts_of(self, poll_id):
        """{option number as text: votes}. Why the database adds up: at most 64 rows for each option."""
        rows = self.db.execute("SELECT number, SUM(n) FROM counts WHERE poll_id = %s GROUP BY number",
                               (poll_id,)).fetchall()
        return {str(number): int(n) for number, n in rows}

    def kept_counts(self, poll_id):
        """Why 3 seconds: inside the 5 the result may be old, and the television poll is summed once, not on each look."""
        return self.cached("result:" + poll_id, lambda: self.counts_of(poll_id), RESULT_S)


class PollService:
    """Why a class: a vote and a result are rules that join several steps of the store."""

    def __init__(self, store):
        """Why passed in: the rules use the store and never the clients themselves."""
        self.store = store

    def vote(self, poll_id, person_id, option):
        """Why the store says whether it is the first vote: two devices can ask at the same moment."""
        number = self.store.poll_of(poll_id).number_of(option)
        if not self.store.add_vote(poll_id, person_id, number):
            raise AlreadyVoted()

    def result(self, poll_id):
        """Why the poll first: it names the options, also those nobody chose."""
        poll = self.store.poll_of(poll_id)
        return poll.result(self.store.kept_counts(poll_id))
