"""`from katta.gcp import compute_v1`: the one run-time call google-cloud-compute makes on a CDN, the cache
invalidation of a URL map. A URL map's name is the CDN part's name on the canvas (hyphens or underscores).

The simulated cache drops the path at once, so the operation is done as soon as it is made.

Behaviour follows Cloud CDN's "Cache invalidation overview", read 2026-12-27.
"""

from . import common, errors, managed

# Why: the longest path pattern Cloud CDN takes
_MAX_PATH = 1024

CacheInvalidationRule = managed.proto("CacheInvalidationRule", "path host cache_tags*")


class _Operation:
    """The ExtendedOperation the client returns. Why already done: nothing here takes time to spread."""

    # Why: code waits with result() before it goes on
    def result(self, timeout=None, **kwargs):
        return None

    # Why: the polling form of the same wait
    def done(self, **kwargs):
        return True


def build(world):
    """{name: module} of `compute_v1` for this world."""

    # Why both spellings: a part is named with underscores, a URL map with hyphens
    def holders(parts, name):
        return [(n, name) for n, _ in parts if name in (n, n.replace("_", "-"))]

    find, _, call = common.road(world, "cdn", "URL map", "cdn", holders)

    class UrlMapsClient:
        """compute_v1.UrlMapsClient: only invalidate_cache is run from code."""

        # Why any arguments: transports and credentials are accepted and never used
        def __init__(self, *args, **kwargs):
            pass

        def invalidate_cache(self, request=None, *, project=None, url_map=None,
                             cache_invalidation_rule_resource=None, retry=None, timeout=None, metadata=()):
            asked = dict(request or {})
            url_map = url_map or asked.get("url_map")
            rule = cache_invalidation_rule_resource or asked.get("cache_invalidation_rule_resource")
            read = rule.get if isinstance(rule, dict) else lambda key: getattr(rule, key, None)
            if not url_map or rule is None:
                raise errors.BadRequest("invalidate_cache needs url_map and cache_invalidation_rule_resource")
            if read("host") or read("cache_tags"):
                raise errors.BadRequest("host and cache_tags are not available here; invalidate by path")
            path = read("path")
            # Why these three: Cloud CDN's path rules; a pattern it refuses must not purge here
            if not (isinstance(path, str) and path.startswith("/") and len(path) <= _MAX_PATH) \
                    or "?" in path or "#" in path or "*" in path[:-1]:
                raise errors.BadRequest(f"Invalid value for field 'resource.path': '{path}'. The path must start with "
                                        "'/', hold no '?' or '#', and '*' only as its last character.")
            part = find(url_map)
            if part is None:
                raise errors.NotFound(f"The resource 'projects/{common.PROJECT}/global/urlMaps/{url_map}' was not found")
            call(part, "gcp.invalidate", (), {"path": path})
            return _Operation()

    return {"compute_v1": common.namespace("compute_v1", {"UrlMapsClient": UrlMapsClient,
                                                         "CacheInvalidationRule": CacheInvalidationRule})}
