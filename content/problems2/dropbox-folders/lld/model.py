"""The behaviour model of dropbox-folders (23-LLD-JUDGE-PLAN.md section 7.2).

Why it exists: the race test (L-G10) and the random sequences (L-G11) cannot list every answer by hand, so they ask this
model what the description allows after a given history. Plain, one process, written from problem.yaml; not a design.
"""

import copy as _copy

# Why a table: the request's method and path decide which rule of the description answers it.
ROUTES = [
    ("POST", "/folders/{folder_id}/entries", "make_entry"),
    ("PATCH", "/entries/{entry_id}", "move_entry"),
    ("DELETE", "/entries/{entry_id}", "delete_entry"),
    ("GET", "/folders/{folder_id}/entries", "list_entries"),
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
        # Why one table by id: a move then changes one entry, whatever is below it.
        self.entries = {}
        self.made = 0
        # Why: next is opaque, so the model remembers after which name each value the service gave continues.
        self.tokens = {}

    def is_folder(self, folder_id):
        return folder_id == "root" or self.entries.get(folder_id, {}).get("kind") == "folder"

    def taken(self, folder_id, name, but=None):
        return any(e["parent"] == folder_id and e["name"] == name and i != but for i, e in self.entries.items())

    def chain(self, entry_id):
        ids = []
        while entry_id != "root":
            ids.append(entry_id)
            entry_id = self.entries[entry_id]["parent"]
        return ids

    def make_entry(self, got, body, folder_id):
        if body.get("kind") not in ("file", "folder"):
            return error(400, "invalid_kind")
        if not self.is_folder(folder_id):
            return error(404, "not_found")
        if self.taken(folder_id, body.get("name")):
            return error(409, "name_taken")
        self.made += 1
        entry_id = got.get("entry_id")
        if not isinstance(entry_id, str) or entry_id == "root" or entry_id in self.entries:
            entry_id = "new-%d" % self.made
        self.entries[entry_id] = {"name": body.get("name"), "kind": body["kind"], "parent": folder_id}
        return 201, {"entry_id": entry_id}

    def move_entry(self, got, body, entry_id):
        folder_id = body.get("folder_id")
        if entry_id not in self.entries or not self.is_folder(folder_id):
            return error(404, "not_found")
        if entry_id in self.chain(folder_id):
            return error(409, "into_itself")
        if self.taken(folder_id, body.get("name"), but=entry_id):
            return error(409, "name_taken")
        self.entries[entry_id].update(parent=folder_id, name=body.get("name"))
        return 200, {"path": "".join("/" + str(self.entries[i]["name"]) for i in reversed(self.chain(entry_id)))}

    def delete_entry(self, got, body, entry_id):
        if entry_id not in self.entries:
            return error(404, "not_found")
        below = [i for i in self.entries if entry_id in self.chain(i)]
        for i in below:
            del self.entries[i]
        return 200, {"deleted_count": len(below)}

    def list_entries(self, got, body, folder_id, after):
        if not self.is_folder(folder_id):
            return error(404, "not_found")
        rows = sorted((str(e["name"]), i) for i, e in self.entries.items() if e["parent"] == folder_id)
        last = self.tokens.get((folder_id, after))
        if last is not None:
            rows = [r for r in rows if r[0] > last]
        page = rows[:100]
        nxt = "end"
        if len(rows) > 100:
            nxt = (got or {}).get("next") or "more"
            if nxt in ("end", "start"):
                nxt = "more"
            self.tokens[(folder_id, nxt)] = page[-1][0]
        return 200, {"entries": [{"entry_id": i, "name": n} for n, i in page], "next": nxt}
