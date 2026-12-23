"""The behaviour model of wix-page-versions (23-LLD-JUDGE-PLAN.md section 7.2).

Why it exists: the race test (L-G10) and the random sequences (L-G11) cannot list every answer by hand, so they ask this
model what the description allows after a given history. Plain, one process, written from problem.yaml; not a design.
"""

import copy as _copy

# Why a table: the request's method and path decide which rule of the description answers it.
ROUTES = [
    ("PUT", "/sites/{site_id}/draft", "save_draft"),
    ("POST", "/sites/{site_id}/publish", "publish"),
    ("POST", "/sites/{site_id}/restore", "restore"),
    ("GET", "/sites/{site_id}/page", "show_page"),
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
        # Why: site -> draft version and blocks, the based_on that made it, and every page version with its time.
        self.sites = {}

    def bad_blocks(self, blocks):
        return not (isinstance(blocks, list) and len(blocks) <= 100 and all(isinstance(b, str) and len(b) <= 2000 for b in blocks))

    def save_draft(self, got, body, site_id):
        blocks, based_on = body.get("blocks"), body.get("based_on")
        if self.bad_blocks(blocks) or not isinstance(based_on, int) or based_on < 0:
            return 422, {}
        site = self.sites.get(site_id) or {"version": 0, "based": None, "draft": None, "pages": []}
        if not (site["version"] and site["based"] == based_on and site["draft"] == blocks):
            if based_on != site["version"]:
                return error(409, "draft_changed")
            site.update(version=site["version"] + 1, based=based_on, draft=list(blocks))
            self.sites[site_id] = site
        return 200, {"draft_version": site["version"]}

    def publish(self, got, body, site_id):
        if not isinstance(body.get("draft_version"), int):
            return 422, {}
        site = self.sites.get(site_id)
        if site is None:
            return error(404, "not_found")
        if body["draft_version"] != site["version"]:
            return error(409, "draft_changed")
        site["pages"].append((self.done, site["draft"]))
        return 201, {"page_version": len(site["pages"])}

    def restore(self, got, body, site_id):
        wanted = body.get("page_version")
        if not isinstance(wanted, int):
            return 422, {}
        site = self.sites.get(site_id)
        if site is None or not 1 <= wanted <= len(site["pages"]):
            return error(404, "not_found")
        site["pages"].append((self.done, site["pages"][wanted - 1][1]))
        return 201, {"page_version": len(site["pages"])}

    def show_page(self, got, body, site_id):
        pages = (self.sites.get(site_id) or {}).get("pages", [])
        # Why more than one version may be answered: a publish shows within 60 seconds.
        allowed = [n for n in range(1, len(pages) + 1) if n == len(pages) or pages[n][0] > self.sent - 60000]
        if not pages or (pages[0][0] > self.sent - 60000 and (got or {}).get("error") == "not_found"):
            return error(404, "not_found")
        n = (got or {}).get("page_version")
        n = n if n in allowed else len(pages)
        return 200, {"page_version": n, "blocks": pages[n - 1][1]}
