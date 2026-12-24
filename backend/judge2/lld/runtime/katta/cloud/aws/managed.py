"""What the boto3 clients of the managed services (secrets, keys, workflows, user pools, models, monitoring,
warehouses and the like) share: their errors, the road to a part and the refusal of what is not modelled.
"""

from .. import common as shared
from . import engine
from .errors import ClientError

ACCOUNT = "us-east-1:000000000000"


def error(code, message, op, status=400):
    """botocore's ClientError. Why one maker: every refusal of these clients has the same shape."""
    return ClientError({"Error": {"Code": code, "Message": message},
                        "ResponseMetadata": {"HTTPStatusCode": status, "RetryAttempts": 0}}, op)


def service(name, handlers, where, why="", special=None, prepare=None):
    """An engine.Service in which every run-time operation without a handler refuses with `special[method]` or `why`.
    Why filled in here: an operation that botocore adds is refused in words instead of breaking the client."""
    special = special or {}
    refused = {m: special.get(m, why) for m in engine.model(name)["ops"] if m not in handlers}
    return engine.Service(name, handlers, where, refused=refused, prepare=prepare)


def road(world, kind, noun, generic, holders, code="ResourceNotFoundException"):
    """(find, parts, call) of common.road for a kind of part. `code`: the error for a name two parts hold."""
    def fail(why, message):
        return error(code if why == "duplicate" else "AccessDeniedException", message, noun)

    return shared.road(world, "aws", kind, noun, generic, holders, fail, lambda e: e,
                       nothing=f"there is no AWS {noun} part on the canvas")


def named_or_only(parts, name):
    """The part called `name`; with one part of the kind on the canvas, any name means it. Why: a user pool's ids and a
    model's id are made by AWS, and code reads them from its settings."""
    found = [(n, name) for n, _ in parts if n == name]
    return found or ([(parts[0][0], name)] if len(parts) == 1 else [])


def by_part_name(parts, name):
    """The holder of a resource that is named after its part (a state machine, a user pool, a model)."""
    return [(n, name) for n, _ in parts if n == name]
