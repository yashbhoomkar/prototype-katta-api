"""Image serving's behaviour model (23-LLD-JUDGE-PLAN.md section 7.2).

Why it exists: the race test (L-G10) and the random sequences (L-G11) cannot list every expected response by hand,
so they ask this model which responses the description allows after a given history. It is a plain, single-process
description of the two endpoints, written from problem.yaml. It is not a design and is never sent to the browser.
"""

import copy as _copy
from urllib.parse import unquote as _unquote

# Why: problem.yaml's limit of a photo, counted in characters.
PHOTO_MAX = 10_000
# Why refused in a name: a customer views a photo at /images/{image_id}, and these end or split a path segment.
NOT_IN_A_NAME = ("/", "?", "#")


def _error(status, code):
    """The description's error body, always {"error": "<code>"}."""
    return (status, {"error": code})


class Model:
    """The state of the service as the description defines it: the photo behind every name ever given."""

    def __init__(self):
        # Why only name to photo and restaurant: a photo never changes and is never removed, so nothing else matters.
        self.photos = {}

    def copy(self):
        """An independent copy, to try another order of the same racing requests."""
        return _copy.deepcopy(self)

    @staticmethod
    def _same(expected, actual):
        """Why extra fields pass: only the described fields are the service's promise (21 section 13, row 12)."""
        status, body = expected
        got = actual[1] if isinstance(actual[1], dict) else {}
        return actual[0] == status and all(got.get(k) == v for k, v in body.items())

    def _view(self, image_id, response):
        """Why one truth and no cache rule: a photo never changes, so a copy of it can never be out of date."""
        if image_id in self.photos:
            restaurant_id, photo = self.photos[image_id]
            truth = (200, {"image_id": image_id, "restaurant_id": restaurant_id, "photo": photo})
        else:
            truth = _error(404, "not_found")
        if self._same(truth, response):
            return None
        return f"GET /images/{image_id} gave {response[0]} {response[1]}; allowed: {truth[0]} {truth[1]}"[:600]

    def _upload(self, restaurant_id, body, response):
        """Why the size checks first: a refused photo stores nothing, whatever else is true."""
        photo = (body or {}).get("photo")
        status, got = response[0], response[1] if isinstance(response[1], dict) else {}
        if photo == "" or len(photo) > PHOTO_MAX:
            expected = _error(400, "empty_photo") if photo == "" else _error(413, "too_large")
            if self._same(expected, response):
                return None
            return f"the upload gave {status} {got}; allowed: {expected[0]} {expected[1]}"[:600]
        if status != 200:
            return f"the upload gave {status} {got}; a photo of 1 to 10,000 characters is saved: 200"[:600]
        image_id = got.get("image_id")
        if not isinstance(image_id, str) or not image_id or any(c in image_id for c in NOT_IN_A_NAME):
            return f"the upload gave the name {image_id!r}; a name must fit in /images/{{image_id}}"
        if image_id in self.photos:
            return f"the upload gave the name {image_id!r}, which an earlier photo has; no name is given to two photos"
        if got.get("restaurant_id") != restaurant_id:
            return f"the upload gave restaurant_id {got.get('restaurant_id')!r}; allowed: {restaurant_id!r}"
        self.photos[image_id] = (restaurant_id, photo)
        return None

    # Why the unused times and query: every problem's model is called with the same arguments (L-G10, L-G11).
    def observe(self, method, path, body, sent_ms, done_ms, response, query=None):
        """None if `response` is allowed after the history so far (and record it), else the reason it is not."""
        # Why decoded: the server reads "%3A" in a path as ":", so the model must hold the same text.
        parts = [_unquote(p) for p in path.split("/")]
        if method == "GET" and len(parts) == 3 and parts[1] == "images":
            return self._view(parts[2], response)
        if method == "POST" and len(parts) == 4 and parts[1] == "restaurants" and parts[3] == "images":
            return self._upload(parts[2], body, response)
        # Why an error, not a pass: a request the description does not have means the test itself is wrong.
        raise ValueError(f"image serving has no endpoint {method} {path}")
