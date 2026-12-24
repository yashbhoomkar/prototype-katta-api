"""The behaviour model of shopify-import (23-LLD-JUDGE-PLAN.md section 7.2).

Why it exists: the race test (L-G10) and the random sequences (L-G11) cannot list every answer by hand, so they ask this
model what the description allows after a given history. Plain, one process, written from problem.yaml; not a design.
"""

import copy as _copy

# Why a table: the request's method and path decide which rule of the description answers it.
ROUTES = [
    ("POST", "/imports", "start_import"),
    ("GET", "/imports/{import_id}", "show_import"),
    ("GET", "/imports/{import_id}/errors", "show_errors"),
    ("GET", "/products/{product_id}", "show_product"),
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
        # Why: imports by their key, and every write of each product in the order they were accepted.
        self.imports = {}
        self.products = {}

    def start_import(self, got, body, **unused):
        rows = body.get("rows") or []
        if not rows:
            return error(400, "empty_list")
        key = body.get("import_key")
        if key not in self.imports:
            import_id = got.get("import_id")
            if not isinstance(import_id, str) or any(i["id"] == import_id for i in self.imports.values()):
                import_id = "new-%d" % len(self.imports)
            bad = [n for n, r in enumerate(rows, 1) if r.get("cents") < 0]
            item = {"id": import_id, "sent": self.sent, "done": self.done, "total": len(rows), "bad": bad}
            self.imports[key] = item
            mine = {}
            for r in rows:
                if r.get("cents") >= 0:
                    mine[r.get("product_id")] = (r.get("name"), r.get("cents"))
            for product_id, value in mine.items():
                self.products.setdefault(product_id, []).append((item, value))
        return 202, {"import_id": self.imports[key]["id"]}

    def find(self, import_id):
        return next((i for i in self.imports.values() if i["id"] == import_id), None)

    def sure(self, item):
        # Why: only a small import has a promised time.
        return item["total"] <= 1000 and self.sent - item["done"] >= 60000

    def show_import(self, got, body, import_id):
        item = self.find(import_id)
        if item is None:
            return error(404, "not_found")
        total, bad = item["total"], len(item["bad"])
        end = {"status": "finished", "done": total - bad, "failed": bad, "total": total}
        done, failed = got.get("done"), got.get("failed")
        if self.sure(item) or not (isinstance(done, int) and isinstance(failed, int)):
            return 200, end
        # Why any count in between: the work goes on behind the answer.
        if got.get("status") == "running" and 0 <= done <= total - bad and 0 <= failed <= bad:
            return 200, {"status": "running", "done": done, "failed": failed, "total": total}
        return 200, end

    def show_errors(self, got, body, import_id):
        item = self.find(import_id)
        if item is None:
            return error(404, "not_found")
        rows = item["bad"]
        if not self.sure(item):
            theirs = got.get("errors")
            if isinstance(theirs, list):
                seen = [e.get("row") for e in theirs if isinstance(e, dict)]
                rows = [n for n in rows if n in seen]
        return 200, {"errors": [{"row": n, "reason": "invalid_cents"} for n in rows]}

    def show_product(self, got, body, product_id):
        writes = self.products.get(product_id, [])
        # Why: a write no longer counts once a later import, accepted after it was surely finished, is surely finished too.
        live = [(i, v) for i, v in writes
                if not any(self.sure(j) and j["sent"] >= i["done"] + 60000 and i["total"] <= 1000 for j, _ in writes)]
        for _, value in live:
            if got.get("name") == value[0] and got.get("cents") == value[1]:
                return 200, {"name": value[0], "cents": value[1]}
        finished = [v for i, v in live if self.sure(i)]
        if not finished:
            if got.get("error") == "not_found" or not live:
                return error(404, "not_found")
            finished = [live[-1][1]]
        return 200, {"name": finished[-1][0], "cents": finished[-1][1]}
