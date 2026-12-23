"""boto3's CloudFront client over the CDN parts: invalidations. A distribution's id is its part's name on the canvas.

The simulated cache drops the paths at once, so an invalidation is Completed as soon as it is made.

Behaviour follows the Amazon CloudFront API Reference (CreateInvalidation), read 2026-12-23.
"""

import datetime as _dt

from .. import common as shared
from . import engine
from .errors import ClientError


def _error(code, message, status=400):
    return ClientError({"Error": {"Code": code, "Message": message},
                        "ResponseMetadata": {"HTTPStatusCode": status, "RetryAttempts": 0}}, "CloudFront")


def service(world):
    """The CloudFront service of one world."""

    def holders(parts, name):
        return [(pname, name) for pname, _ in parts if pname == name]

    def fail(why, message):
        return _error("InvalidArgument", message)

    find, parts, call = shared.road(world, "aws", "cdn", "distribution", "CDN", holders, fail, lambda e: e,
                                    nothing="there is no CloudFront part on the canvas")
    new_datetime = world.sandbox.facade_attr("datetime", "datetime")

    def on(distribution, op, body):
        found = find(distribution)
        if found is None:
            raise _error("NoSuchDistribution", "The specified distribution does not exist.", 404)
        return call(found[0], op, (), body)

    # Why copied: the part's record must not change under the reader's edits
    def described(made):
        at = _dt.datetime.fromtimestamp(made["at_ms"] // 1000, _dt.timezone.utc)
        return {"Id": made["id"], "Status": "Completed",
                "CreateTime": new_datetime(*at.timetuple()[:6], tzinfo=_dt.timezone.utc),
                "InvalidationBatch": {"Paths": {"Quantity": len(made["paths"]), "Items": list(made["paths"])},
                                      "CallerReference": made["reference"]}}

    def create_invalidation(client, params):
        batch = params["InvalidationBatch"]
        paths = list(batch["Paths"].get("Items") or ())
        if batch["Paths"]["Quantity"] != len(paths):
            raise _error("InconsistentQuantities", "The value of Quantity and the size of Items don't match.")
        if not paths or any(not isinstance(p, str) or not p.startswith("/") or "*" in p[:-1] for p in paths):
            raise _error("InvalidArgument", "Each path starts with / and may end with one *.")
        made = on(params["DistributionId"], "aws.invalidate",
                  {"paths": paths, "reference": batch["CallerReference"]})
        if made is None:
            raise _error("InvalidArgument", "Your request contains a CallerReference that was used with a different "
                                            "set of paths.")
        return {"Location": "https://cloudfront.amazonaws.com/2020-05-31/distribution/"
                            f"{params['DistributionId']}/invalidation/{made['id']}", "Invalidation": described(made)}

    def get_invalidation(client, params):
        for made in on(params["DistributionId"], "aws.invalidations", {}):
            if made["id"] == params["Id"]:
                return {"Invalidation": described(made)}
        raise _error("NoSuchInvalidation", "The specified invalidation does not exist.", 404)

    def list_invalidations(client, params):
        rows = [{"Id": m["id"], "CreateTime": described(m)["CreateTime"], "Status": "Completed"}
                for m in reversed(on(params["DistributionId"], "aws.invalidations", {}))]
        return {"InvalidationList": {"Marker": "", "MaxItems": 100, "IsTruncated": False, "Quantity": len(rows),
                                     "Items": rows}}

    handlers = {"create_invalidation": create_invalidation, "get_invalidation": get_invalidation,
                "list_invalidations": list_invalidations}
    return engine.Service("cloudfront", handlers, "in the CDN part's file (.yaml)")
