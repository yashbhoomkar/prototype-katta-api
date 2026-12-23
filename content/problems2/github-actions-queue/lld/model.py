"""The behaviour model of github-actions-queue (23-LLD-JUDGE-PLAN.md section 7.2).

Why it exists: the race test (L-G10) and the random sequences (L-G11) cannot list every answer by hand, so they ask this
model what the description allows after a given history. Plain, one process, written from problem.yaml; not a design.
"""

import copy as _copy

# Why a table: the request's method and path decide which rule of the description answers it.
ROUTES = [
    ("POST", "/pools/{pool_id}/jobs", "add_job"),
    ("POST", "/pools/{pool_id}/take", "take_job"),
    ("POST", "/takes/{take_id}/done", "finish"),
]


def error(status, code):
    """The description's error body, always {"error": "<code>"}."""
    return status, {"error": code}


def match(template, path):
    """The path parameters when `path` fits `template`, else None."""
    want, have = template.split("/"), path.split("/")
    if len(want) != len(have):
        return None
    found = {}
    for w, h in zip(want, have):
        if w.startswith("{"):
            found[w[1:-1]] = h
        elif w != h:
            return None
    return found


class Model:
    """The state of the service as the description defines it."""

    def __init__(self):
        self.start()

    def copy(self):
        """An independent copy, to try another order of the same racing requests."""
        return _copy.deepcopy(self)

    # Why the time range: a request may be handled at any moment between its sending and its answer.
    def observe(self, method, path, body, sent_ms, done_ms, response, query=None):
        """None if `response` is allowed after the history so far (and record it), else the reason it is not."""
        self.sent, self.done = sent_ms, done_ms
        status, got = response[0], response[1] if isinstance(response[1], dict) else {}
        for verb, template, name in ROUTES:
            found = match(template, path) if verb == method else None
            if found is None:
                continue
            want_status, want = getattr(self, name)(got, body or {}, **found, **(query or {}))
            # Why extra fields pass: only the described fields are the service's promise.
            if status == want_status and all(k in got and got[k] == v for k, v in want.items()):
                return None
            return f"{method} {path} gave {status} {got}; allowed: {want_status} {want}"[:600]
        raise ValueError(f"the description has no endpoint {method} {path}")

    # ---- the rules of this problem: each method gets the answer (for ids the service picks), the body, the path and the query ----

    def start(self):
        # Why lists by pool: the order of the jobs is the order in which they were added.
        self.pools = {}
        self.takes = {}

    def add_job(self, got, body, pool_id):
        pool = self.pools.setdefault(pool_id, [])
        for job in pool:
            if job["key"] == body.get("job_key"):
                return 201, {"job_id": job["id"]}
        job_id = got.get("job_id")
        if not isinstance(job_id, str) or not job_id or any(j["id"] == job_id for p in self.pools.values() for j in p):
            return 201, {"job_id": "a new id"}
        pool.append({"id": job_id, "key": body.get("job_key"), "take": None, "at": 0, "hold": 0, "done": False})
        return 201, {"job_id": job_id}

    def take_job(self, got, body, pool_id):
        if not 5 <= body.get("hold_seconds") <= 600:
            return error(400, "invalid_hold")
        for job in self.pools.get(pool_id, []):
            # Why from the sending of the old take: its hold starts somewhere between then and its answer.
            if job["done"] or (job["take"] is not None and self.sent - job["at"] < job["hold"]):
                continue
            take_id = got.get("take_id")
            if not isinstance(take_id, str) or not take_id or take_id in self.takes:
                return 200, {"job_id": job["id"], "take_id": "a new id"}
            job.update(take=take_id, at=self.done, hold=body["hold_seconds"] * 1000)
            self.takes[take_id] = (pool_id, job["id"])
            return 200, {"job_id": job["id"], "take_id": take_id}
        return error(404, "nothing_waiting")

    def finish(self, got, body, take_id):
        if take_id not in self.takes:
            return error(404, "not_found")
        pool_id, job_id = self.takes[take_id]
        job = next(j for j in self.pools[pool_id] if j["id"] == job_id)
        if job["take"] != take_id:
            return error(409, "taken_over")
        job["done"] = True
        return 200, {"done": True}
