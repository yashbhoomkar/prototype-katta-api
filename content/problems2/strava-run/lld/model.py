"""The behaviour model of strava-run (23-LLD-JUDGE-PLAN.md section 7.2).

Why it exists: the race test (L-G10) and the random sequences (L-G11) cannot list every answer by hand, so they ask this
model what the description allows after a given history. Plain, one process, written from problem.yaml; not a design.
"""

import copy as _copy

# Why a table: the request's method and path decide which rule of the description answers it.
ROUTES = [
    ("POST", "/runs", "start_run"),
    ("POST", "/runs/{run_id}/parts", "add_part"),
    ("POST", "/runs/{run_id}/finish", "finish_run"),
    ("GET", "/runs/{run_id}", "show_run"),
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
        # Why: run -> its parts and whether it is finished is all the description remembers.
        self.runs = {}

    def start_run(self, got, body):
        run_id = got.get("run_id")
        self.runs[run_id] = {"parts": {}, "finished": False}
        return 201, {"run_id": run_id}

    def add_part(self, got, body, run_id):
        if not 0 <= body["metres"] <= 2000 or body["part_no"] < 1:
            return error(400, "invalid_part")
        run = self.runs.get(run_id)
        if run is None:
            return error(404, "not_found")
        if run["finished"]:
            return error(409, "finished")
        run["parts"].setdefault(body["part_no"], body["metres"])
        return 201, {"part_no": body["part_no"]}

    def finish_run(self, got, body, run_id):
        run = self.runs.get(run_id)
        if run is None:
            return error(404, "not_found")
        if not run["finished"]:
            if any(n not in run["parts"] for n in range(1, body["part_count"] + 1)):
                return error(409, "parts_missing")
            run["finished"] = True
        return 200, {"metres": sum(run["parts"].values())}

    def show_run(self, got, body, run_id):
        run = self.runs.get(run_id)
        if run is None:
            return error(404, "not_found")
        return 200, {"metres": sum(run["parts"].values()), "finished": run["finished"]}
