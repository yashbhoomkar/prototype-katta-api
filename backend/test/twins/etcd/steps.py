# The part of the etcd twin that both sides run word for word: our world (ours.js) and the real server
# (scripts/twin-record-etcd.py). `c` is the python-etcd3-shaped client, `sleep` waits on that side's clock.


# Why relative: the store's revision number depends on everything that ran before the case
def meta(m, base):
    return {"version": m.version, "created": m.create_revision - base, "modified": m.mod_revision - base,
            "leased": bool(m.lease_id)}


def text(v):
    return None if v is None else v.decode("utf-8")


def compare(spec):
    what, key, op, want = spec
    built = getattr(c.transactions, what.lower())(key)
    return built == want if op == "==" else built != want if op == "!=" else built < want if op == "<" else built > want


def operation(spec, leases):
    if spec[0] == "put":
        return c.transactions.put(spec[1], spec[2], leases.get(spec[3]) if len(spec) > 3 else None)
    return (c.transactions.get if spec[0] == "get" else c.transactions.delete)(spec[1])


def run_step(step, base, leases, locks):
    op, a = step[0], step[1:]
    if op == "put":
        c.put(a[0], a[1], lease=leases.get(a[2]) if len(a) > 2 else None)
        return "ok"
    if op == "get":
        value, m = c.get(a[0])
        return None if m is None else [text(value), meta(m, base)]
    if op == "get_prefix":
        return [[m.key.decode(), text(v), meta(m, base)] for v, m in c.get_prefix(a[0])]
    if op == "delete":
        return bool(c.delete(a[0]))
    if op == "delete_prefix":
        return c.delete_prefix(a[0]).deleted
    if op == "txn":
        ok, replies = c.transaction([compare(x) for x in a[0]], [operation(x, leases) for x in a[1]],
                                    [operation(x, leases) for x in a[2]])
        branch = a[1] if ok else a[2]
        shown = []
        for spec, reply in zip(branch, replies):
            shown.append([[text(v), meta(m, base)] for v, m in reply] if spec[0] == "get" else spec[0])
        return [bool(ok), shown]
    if op == "replace":
        return bool(c.replace(a[0], a[1], a[2]))
    if op == "put_if_not_exists":
        return bool(c.put_if_not_exists(a[0], a[1]))
    if op == "lease":
        leases[a[0]] = c.lease(a[1])
        return "ok"
    if op == "refresh":
        leases[a[0]].refresh()
        return "ok"
    if op == "revoke":
        leases[a[0]].revoke()
        return "ok"
    if op == "info":
        lease = leases[a[0]]
        remaining = lease.remaining_ttl
        return [lease.granted_ttl, "gone" if remaining < 0 else "alive", sorted(k.decode() for k in lease.keys)]
    if op == "lock":
        locks[a[0]] = c.lock(a[1], ttl=a[2])
        return "ok"
    if op == "acquire":
        return bool(locks[a[0]].acquire(timeout=a[1]))
    if op == "release":
        return bool(locks[a[0]].release())
    if op == "held":
        return bool(locks[a[0]].is_acquired())
    if op == "watch":
        got = c.watch_once(a[0], timeout=2, start_revision=base + a[1])
        return [type(got).__name__, got.key.decode(), got.value.decode(), got.mod_revision - base, got.version]
    if op == "watch_prefix":
        got = c.watch_prefix_once(a[0], timeout=a[2], start_revision=None if a[1] is None else base + a[1])
        return [type(got).__name__, got.key.decode(), got.value.decode()]
    if op == "sleep":
        sleep(a[0])
        return "ok"
    raise ValueError(op)


def run_case(case):
    # Why a written key first: its revision is the zero of this case
    base = c.put("/_base", "x").header.revision
    leases, locks, out = {}, {}, []
    for step in case["steps"]:
        # Why one try per step: the reader's code carries on after a refused call
        try:
            out.append(run_step(step, base, leases, locks))
        except Exception as e:
            out.append({"error": type(e).__name__})
    return out
