# list_server.py -- the server's handlers. Copies are set on the canvas.
# Sample (correct): SQL; the playlist's row is locked while its songs change.
import json
import uuid

from katta import APIRouter, BaseModel, HTTPException, sql
from katta import OperationalError
from katta import RedisError, redis

router = APIRouter()
cache = redis("list_cache")
# Why 600: long enough for most reads to be hits, and an entry that a failed cache write left old does not stay.
KEPT_S = 600
db = sql("list_db")
STORE_ERRORS = (OperationalError,)
# Why: the problem's limit, so that one list stays small enough to read in one piece.
MOST = 10000


# Why models: the bodies are declared as in FastAPI; main.py has already checked their types.
class Playlist(BaseModel):
    owner: str


class Change(BaseModel):
    version: int
    action: str
    song_id: str
    place: int


def fail(status, code):
    """The description's error body, {"error": code}."""
    raise HTTPException(status, detail={"error": code})


def changed(songs, action, song_id, place):
    """The new list, or None if the place does not fit. Why one function: every check is made on the list that is saved."""
    songs = list(songs)
    if action == "add":
        if not 0 <= place <= len(songs) or len(songs) >= MOST:
            return None
        songs.insert(place, song_id)
        return songs
    if not 0 <= place < len(songs):
        return None
    if action == "remove":
        if songs[place] != song_id:
            return None
        del songs[place]
        return songs
    if action == "move" and song_id in songs:
        songs.remove(song_id); songs.insert(place, song_id)
        return songs
    return None


def save_new(playlist_id, owner):
    """One row for the whole list."""
    db.execute("INSERT INTO playlists (playlist_id, owner, version, songs) VALUES (%s, %s, 1, '[]')", (playlist_id, owner))


def save_change(playlist_id, body):
    """Why the lock: the second change waits, then sees the new version and is refused."""
    with db.transaction():
        row = db.execute("SELECT version, songs FROM playlists WHERE playlist_id = %s FOR UPDATE", (playlist_id,)).fetchone()
        if row is None:
            fail(404, "not_found")
        if row[0] != body.version:
            fail(409, "old_version")
        songs = changed(json.loads(row[1]), body.action, body.song_id, body.place)
        if songs is None:
            fail(400, "invalid_place")
        db.execute("UPDATE playlists SET version = %s, songs = %s WHERE playlist_id = %s",
                   (body.version + 1, json.dumps(songs), playlist_id))
    return body.version + 1, songs


def load(playlist_id):
    """(version, songs), or None."""
    row = db.execute("SELECT version, songs FROM playlists WHERE playlist_id = %s", (playlist_id,)).fetchone()
    return (row[0], json.loads(row[1])) if row else None


def key_of(playlist_id):
    """The cache key of one playlist."""
    return "list:" + playlist_id


def forget(playlist_id):
    """Empties the entry before a write. Why a failure is passed over: the store holds the truth, so changes go on."""
    try:
        cache.delete(key_of(playlist_id))
    except RedisError:
        pass


def keep(playlist_id, row):
    """Puts (version, songs) in the cache. Why a sorted set scored by version: a slow reader that adds an old version
    cannot push a newer one out. Why a failure is passed over: the store already holds the change."""
    key = key_of(playlist_id)
    try:
        cache.zadd(key, {json.dumps([row[0], row[1]]): row[0]})
        cache.zremrangebyscore(key, 0, row[0] - 1)
        cache.expire(key, KEPT_S)
    except RedisError:
        pass


def newest(playlist_id):
    """(version, songs) from the cache, else from the store. Why a cache: one famous playlist is read more often than
    one part of a store can answer."""
    try:
        top = cache.zrevrange(key_of(playlist_id), 0, 0)
    except RedisError:
        top = []
    if top:
        return json.loads(top[0])
    row = load(playlist_id)
    if row is not None:
        keep(playlist_id, row)
    return row


@router.post("/playlists", status_code=201)
def make_playlist(body: Playlist):
    """Why a random id: any server can make one without asking another."""
    playlist_id = uuid.uuid4().hex
    try:
        save_new(playlist_id, body.owner)
    except STORE_ERRORS:
        fail(503, "unavailable")
    return {"playlist_id": playlist_id, "version": 1}


@router.post("/playlists/{playlist_id}/changes")
def change(playlist_id: str, body: Change):
    """Why the store does the check and the write together: two friends can press at the same moment."""
    try:
        forget(playlist_id)
        version, songs = save_change(playlist_id, body)
        keep(playlist_id, (version, songs))
        return {"version": version}
    except STORE_ERRORS:
        fail(503, "unavailable")


@router.get("/playlists/{playlist_id}")
def show(playlist_id: str):
    """Why one read: the version and the songs must belong together."""
    try:
        row = newest(playlist_id)
    except STORE_ERRORS:
        fail(503, "unavailable")
    if row is None:
        fail(404, "not_found")
    return {"version": row[0], "song_ids": row[1]}
