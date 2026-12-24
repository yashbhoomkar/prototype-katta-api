"""The behaviour model of whatsapp-sign-in-codes (23-LLD-JUDGE-PLAN.md section 7.2).

Why it exists: the race test (L-G10) and the random sequences (L-G11) cannot list every answer by hand, so they ask this
model what the description allows after a given history. Plain, one process, written from problem.yaml; not a design.
"""

import copy as _copy

# Why a table: the request's method and path decide which rule of the description answers it.
ROUTES = [
    ("POST", "/codes", "send_code"),
    ("POST", "/codes/{request_id}/check", "check_code"),
    ("GET", "/sms/{phone}", "show_texts"),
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
        # Why: each code with the time it was asked for and answered, its tries and whether it was used.
        self.codes = {}
        # Why a list per phone: the limit and the texts are about one phone, in the order the codes were made.
        self.phones = {}

    def fresh(self, request_id, ms):
        # Why three answers: a request is handled somewhere between its sending and its answer. True, False, or None (either).
        made_sent, made_done = self.codes[request_id]["made"]
        if self.done - made_sent < ms:
            return True
        return False if self.sent - made_done >= ms else None

    def send_code(self, got, body):
        import re
        phone = str(body.get("phone", ""))
        if not re.fullmatch(r"[0-9]{8,15}", phone):
            return error(400, "invalid_phone")
        ages = [self.fresh(r, 600000) for r in self.phones.get(phone, [])]
        if sum(a is True for a in ages) >= 3:
            return error(429, "too_many")
        if sum(a is not False for a in ages) >= 3 and "request_id" not in got:
            return error(429, "too_many")
        request_id = got.get("request_id")
        if not isinstance(request_id, str) or not request_id or request_id in self.codes:
            return 201, {"request_id": "a new id"}
        self.codes[request_id] = {"code": None, "made": (self.sent, self.done), "tries": 0, "used": False}
        self.phones.setdefault(phone, []).append(request_id)
        return 201, {"request_id": request_id, "wait_seconds": 30}

    def check_code(self, got, body, request_id):
        item = self.codes.get(request_id)
        if item is None:
            return error(404, "not_found")
        age = self.fresh(request_id, 300000)
        if item["used"] or item["tries"] >= 5 or age is False or (age is None and got.get("error") == "ended"):
            return error(410, "ended")
        typed = body.get("code")
        # Why learn: the service picks the code; until a text was read, a success is what tells it.
        if item["code"] is None and got.get("signed_in") is True and str(typed).isdigit() and len(typed) == 6:
            item["code"] = typed
        if typed != item["code"]:
            item["tries"] += 1
            return error(403, "wrong_code")
        item["used"] = True
        return 200, {"signed_in": True}

    def show_texts(self, got, body, phone):
        seen = {t.get("request_id"): t.get("code") for t in got.get("texts", []) if isinstance(t, dict)}
        texts = []
        for request_id in self.phones.get(phone, []):
            age = self.fresh(request_id, 600000)
            if age is False or (age is None and request_id not in seen):
                continue
            item = self.codes[request_id]
            code = seen.get(request_id)
            if item["code"] is None and isinstance(code, str) and code.isdigit() and len(code) == 6:
                item["code"] = code
            texts.append({"request_id": request_id, "code": item["code"] or "six digits"})
        return 200, {"texts": texts, "code": texts[-1]["code"] if texts else ""}
