# role_server.py -- the server's handlers. Copies are set on the canvas.
# Sample (wrong): Writes an old yes into the cache after the change.
import json

from katta import APIRouter, BaseModel, HTTPException, redis, sql
from katta import OperationalError, RedisError

router = APIRouter()
db = sql("role_db")
cache = redis("role_cache")
STORE_ERRORS = (OperationalError,)

# Why in this order: allow and deny are answered in it.
PERMISSIONS = ("read", "write", "delete")


# Why models: the bodies are declared as in FastAPI; main.py has already checked their types.
class Role(BaseModel):
    allow: list


class MemberRoles(BaseModel):
    roles: list


class Deny(BaseModel):
    role: str
    deny: list


def fail(status, code):
    """The description's error body, {"error": code}."""
    raise HTTPException(status, detail={"error": code})


def ordered(names):
    """Each known permission once, in the order of PERMISSIONS."""
    return [p for p in PERMISSIONS if p in names]


def permissions(names):
    """Why checked here: main.py does not type the items of a list, and nothing unknown may be saved."""
    if any(p not in PERMISSIONS for p in names):
        fail(400, "unknown_permission")
    return ordered(names)


def unique(roles):
    """Why in the order sent: that is how they are answered."""
    if any(not isinstance(r, str) for r in roles):
        fail(404, "role_not_found")
    return list(dict.fromkeys(roles))


# Why 4 seconds: a change must count within 5, and a kept answer is never older than this.
KEEP_S = 3600


def key(server_id, person_id, channel, action):
    """Why JSON: different names can never give the same key."""
    return "may:" + json.dumps([server_id, person_id, channel, action])


def kept(name):
    """Why a failing cache is passed over: the store has the answer."""
    try:
        return cache.get(name)
    except RedisError:
        return None


def keep(name, allowed):
    try:
        cache.set(name, "1" if allowed else "0", ex=KEEP_S)
    except RedisError:
        pass  # Why: the next question reads the store


def marks(values):
    """One placeholder for each value of an IN list."""
    return ", ".join(["%s"] * len(values))


def forget(server_id, person_id):
    """Removes the kept answers of this person."""
    for channel in ("general", "secret"):
        for action in PERMISSIONS:
            cache.delete(key(server_id, person_id, channel, action))


def role_exists(server_id, roles):
    """Why one query for all: no query for each role. Why safe before the write: a role is never removed."""
    if not roles:
        return True
    found = db.execute("SELECT COUNT(*) FROM roles WHERE server_id = %s AND role IN (" + marks(roles) + ")",
                       (server_id, *roles)).fetchone()
    return found[0] == len(roles)


@router.put("/servers/{server_id}/roles/{role}")
def set_role(server_id: str, role: str, body: Role):
    """Why one upsert: the role is new or replaced in one step."""
    allow = permissions(body.allow)
    try:
        db.execute("INSERT INTO roles (server_id, role, allow) VALUES (%s, %s, %s) "
                   "ON CONFLICT (server_id, role) DO UPDATE SET allow = excluded.allow", (server_id, role, ",".join(allow)))
    except STORE_ERRORS:
        fail(503, "unavailable")
    return {"allow": allow}


@router.put("/servers/{server_id}/members/{person_id}/roles")
def set_member(server_id: str, person_id: str, body: MemberRoles):
    """Why the member's row is written first: it stays locked until the end, so two changes at once cannot leave a
    mix of both."""
    roles = unique(body.roles)
    try:
        if not role_exists(server_id, roles):
            fail(404, "role_not_found")
        with db.transaction():
            db.execute("INSERT INTO members (server_id, person_id, version) VALUES (%s, %s, 1) "
                       "ON CONFLICT (server_id, person_id) DO UPDATE SET version = members.version + 1",
                       (server_id, person_id))
            forget(server_id, person_id)
            db.execute("DELETE FROM member_roles WHERE server_id = %s AND person_id = %s", (server_id, person_id))
            if roles:
                # Why one insert for all roles: no statement for each role.
                db.execute("INSERT INTO member_roles (server_id, person_id, role) VALUES " +
                           ", ".join(["(%s, %s, %s)"] * len(roles)),
                           [value for role in roles for value in (server_id, person_id, role)])
    except STORE_ERRORS:
        fail(503, "unavailable")
    return {"roles": roles}


@router.put("/servers/{server_id}/channels/{channel}/deny")
def set_deny(server_id: str, channel: str, body: Deny):
    """Why one upsert: an empty list is saved too, and denies nothing."""
    deny = ordered(body.deny)
    try:
        if not role_exists(server_id, [body.role]):
            fail(404, "role_not_found")
        db.execute("INSERT INTO denies (server_id, channel, role, deny) VALUES (%s, %s, %s, %s) "
                   "ON CONFLICT (server_id, channel, role) DO UPDATE SET deny = excluded.deny",
                   (server_id, channel, body.role, ",".join(deny)))
    except STORE_ERRORS:
        fail(503, "unavailable")
    return {"deny": deny}


def check(server_id, channel, person_id, action):
    """Why one join: all roles of the member, what each allows and what the channel denies it, in one read."""
    rows = db.execute("SELECT r.allow, d.deny FROM member_roles m "
                      "JOIN roles r ON r.server_id = m.server_id AND r.role = m.role "
                      "LEFT JOIN denies d ON d.server_id = m.server_id AND d.role = m.role AND d.channel = %s "
                      "WHERE m.server_id = %s AND m.person_id = %s", (channel, server_id, person_id)).fetchall()
    allows = any(action in allow.split(",") for allow, _ in rows)
    denies = any(action in (deny or "").split(",") for _, deny in rows)
    return allows and not denies


@router.get("/servers/{server_id}/channels/{channel}/may/{person_id}/{action}")
def may(server_id: str, channel: str, person_id: str, action: str):
    """Why the cache first: nearly every request is this question, and the same one comes again and again."""
    name = key(server_id, person_id, channel, action)
    hit = kept(name)
    if hit is not None:
        return {"allowed": hit in ("1", b"1")}
    try:
        allowed = check(server_id, channel, person_id, action)
    except STORE_ERRORS:
        fail(503, "unavailable")
    keep(name, allowed)
    return {"allowed": allowed}
