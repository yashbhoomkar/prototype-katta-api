"""The news feed's behaviour model (23-LLD-JUDGE-PLAN.md section 7.2).

Why it exists: the race test (L-G10) and the random sequences (L-G11) cannot list every expected response by hand,
so they ask this model which responses the description allows after a given history. It is a plain, single-process
description of the two endpoints, written from problem.yaml. It is not a design and is never sent to the browser.
"""

import copy as _copy
from urllib.parse import unquote

# Why 30000: "a post that was accepted shows in the feed within 30 seconds" (problem.yaml).
FRESH_MS = 30_000
# Why 20: "a feed keeps only the newest 20 posts" (problem.yaml).
FEED_SIZE = 20


def _older(a, b):
    """Why both halves: a is older only if it was answered before b was sent; two posts in flight at once have no order."""
    return a["done_ms"] <= b["sent_ms"] and not b["done_ms"] <= a["sent_ms"]


def _refuse(what, response, allowed):
    """One reason text for both endpoints. Why cut: a long feed must not flood the result screen."""
    return f"{what} gave {response[0]} {response[1]}; allowed: {allowed}"[:600]


class Model:
    """The state of the service as the description defines it: which posts each feed was given, and when."""

    def __init__(self):
        # Why by user: a post goes into one feed only.
        self.feeds = {}  # user_id -> [{"id", "text", "sent_ms", "done_ms"}]
        self.ids = set()

    def copy(self):
        """An independent copy, to try another order of the same racing requests."""
        return _copy.deepcopy(self)

    def _post(self, user, body, sent_ms, done_ms, response):
        """Why always 200: the description names no error for a post."""
        got = response[1] if isinstance(response[1], dict) else {}
        post_id = got.get("id")
        what = f"POST /feeds/{user}/posts"
        if response[0] != 200 or not isinstance(post_id, str) or not post_id:
            return _refuse(what, response, "200 with the id of the new post")
        if post_id in self.ids:
            return _refuse(what, response, "an id that no other post has")
        self.ids.add(post_id)
        self.feeds.setdefault(user, []).append(
            {"id": post_id, "text": body["text"], "sent_ms": sent_ms, "done_ms": done_ms})
        return None

    def _open(self, user, sent_ms, response):
        """Why not one exact list: a post younger than 30 s may still be missing, so only what must hold is checked."""
        posts = {p["id"]: p for p in self.feeds.get(user, [])}
        what = f"GET /feeds/{user}"
        body = response[1] if isinstance(response[1], dict) else {}
        listed = body.get("posts")
        if response[0] != 200 or body.get("user_id") != user or not isinstance(listed, list):
            return _refuse(what, response, "200 with this user_id and a list of posts")
        if len(listed) > FEED_SIZE:
            return _refuse(what, response, "at most 20 posts")
        seen = []
        for item in listed:
            post = posts.get(item.get("id")) if isinstance(item, dict) else None
            if post is None or item.get("text") != post["text"] or post in seen:
                return _refuse(what, response, "only posts of this feed, each once and with its own text")
            if any(_older(earlier, post) for earlier in seen):
                return _refuse(what, response, "newest first")
            seen.append(post)
        for post in posts.values():
            # Why: a post 30 s old may be left out only by 20 posts that are not older than it.
            if post["done_ms"] <= sent_ms - FRESH_MS and post not in seen:
                if len(seen) < FEED_SIZE or any(_older(other, post) for other in seen):
                    return _refuse(what, response, f"a list with the post {post['id']}, accepted 30 s ago or more")
        return None

    # Why the unused query: every problem's model is called with the same arguments (L-G10, L-G11).
    def observe(self, method, path, body, sent_ms, done_ms, response, query=None):
        """None if `response` is allowed after the history so far (and record it), else the reason it is not."""
        parts = [unquote(p) for p in path.split("/")[1:]]
        if method == "GET" and len(parts) == 2 and parts[0] == "feeds":
            return self._open(parts[1], sent_ms, response)
        if method == "POST" and len(parts) == 3 and parts[0] == "feeds" and parts[2] == "posts":
            return self._post(parts[1], body, sent_ms, done_ms, response)
        # Why an error, not a pass: a request the description does not have means the test itself is wrong.
        raise ValueError(f"the news feed has no endpoint {method} {path}")
