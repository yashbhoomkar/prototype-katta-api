"""What the Google clients of the managed services (secrets, keys, warehouses, models and the rest) share: the road to
a part, messages, client bases and the checksum their samples send.
"""

import inspect

from ...errors import ApiException, ClientError, EndpointConnectionError, ReadTimeoutError
from .. import common as shared
from . import common, errors

# Why by code: these parts speak botocore's codes; Google says the same with these classes
_CODES = {"ResourceNotFoundException": errors.NotFound, "NotFoundException": errors.NotFound,
          "ExecutionDoesNotExist": errors.NotFound, "ThrottlingException": errors.ResourceExhausted,
          "Throttling": errors.ResourceExhausted, "LimitExceededException": errors.ResourceExhausted,
          "ResourceExistsException": errors.AlreadyExists, "ExecutionAlreadyExists": errors.AlreadyExists,
          # Why: Secret Manager's answer for a disabled or destroyed version, and KMS's for reading a key out
          "SecretVersionState": errors.FailedPrecondition, "AccessDeniedException": errors.PermissionDenied}


def translate(err):
    """A managed part's error (botocore's, or an ApiException) as a Google client raises it."""
    if isinstance(err, ApiException):
        # Why by status: the time-series part speaks HTTP statuses, not codes
        cls = {404: errors.NotFound, 503: errors.ServiceUnavailable, 504: errors.DeadlineExceeded,
               429: errors.ResourceExhausted}.get(err.status, errors.InvalidArgument)
        return cls(str(err.reason))
    if isinstance(err, ClientError):
        cls = _CODES.get(err.response["Error"]["Code"])
        if cls is not None:
            return cls(err.response["Error"].get("Message", ""))
    return errors.translate(err, grpc=True)


def named_or_only(parts, name):
    """The part called `name`; with one part of the kind on the canvas, any name means it. Why: a project, a model or a
    dataset is named by Google's ids, which code reads from its settings."""
    plain = str(name).replace("-", "_")
    found = [(n, name) for n, _ in parts if n in (name, plain)]
    return found or ([(parts[0][0], name)] if len(parts) == 1 else [])


def road(world, kind, noun, generic, holders=named_or_only):
    """(find, parts, call) of common.road for a managed kind, with api_core's errors; find gives the part's name."""
    # Why NotFound for no part of the cloud: to the reader's code the resource is not there
    def fail(why, message):
        cls = {"duplicate": errors.InvalidArgument, "nothing": errors.NotFound}.get(why, errors.GoogleAPICallError)
        return cls(message)

    find, parts, call = shared.road(world, "gcp", kind, noun, generic, holders, fail, translate,
                                    catch=(ClientError, ReadTimeoutError, EndpointConnectionError, ApiException),
                                    nothing=f"there is no Google Cloud {noun} part on the canvas")

    # Why only the part: the clients keep the name they were given
    def part_of(name):
        found = find(name)
        return None if found is None else found[0]

    return part_of, parts, call


class _Proto(common.Message):
    """A message of an API: named fields, nothing else."""


def proto(name, fields, types_=None, /, **nested):
    """A message class from its field names; `field*` starts as an empty list, `field{}` as an empty dict. Why one
    maker: each service has a dozen messages that differ only in their fields."""
    defaults = {}
    for field in fields.split():
        key = field.rstrip("*{}")
        defaults[key] = list if field.endswith("*") else dict if field.endswith("{}") else None
    return type(name, (_Proto,), {"_fields": defaults, "_types": types_ or {}, **nested})


class Client:
    """What every generated client has: it takes any credentials and options, connects to nothing and closes."""

    __slots__ = ()

    # Why any arguments: credentials, transport and client_options change nothing here
    def __init__(self, *args, **kwargs):
        pass

    # Why: management methods raise it (cloud/common.py management)
    def _refuse(self, method, where, args, kwargs):
        return common.refusal(method, where, None, False)

    # Why: the samples use clients as context managers
    def __enter__(self):
        return self

    # Why: the other half of `with`; errors inside are not swallowed
    def __exit__(self, *exc):
        return False


def methods(cls, table):
    """Gapic methods from `name -> (fields, function(self, arguments))`. Why built: every one takes `request=` or the
    flattened fields plus retry, timeout and metadata, and their signatures must say so. A field written `~name` is
    taken only inside `request=`: the real method has no keyword for it, so code that passes one fails here too."""
    empty = inspect.Parameter.empty
    for name, (fields, run) in table.items():
        flattened = tuple(f for f in fields.split() if not f.startswith("~"))
        every = fields.replace("~", "")

        # Why bound per name: each method needs its own fields and function
        def method(self, request=None, *, _every=every, _flat=flattened, _run=run, _name=name, retry=None, timeout=None,
                   metadata=(), **flat):
            for key in flat:
                if key not in _flat:
                    raise TypeError(f"{type(self).__name__}.{_name}() got an unexpected keyword argument {key!r}")
            return _run(self, common.request(request, _every, **flat))

        params = [inspect.Parameter("self", inspect.Parameter.POSITIONAL_OR_KEYWORD),
                  inspect.Parameter("request", inspect.Parameter.POSITIONAL_OR_KEYWORD, default=None)]
        params += [inspect.Parameter(n, inspect.Parameter.KEYWORD_ONLY, default=None if n != "metadata" else ())
                   for n in [*flattened, "retry", "timeout", "metadata"] if n != "request"]
        method.__signature__ = inspect.Signature([p.replace(annotation=empty) for p in params])
        method.__name__ = method.__qualname__ = name
        setattr(cls, name, method)


def need(args, name):
    """A required field of a request. Why the service's error: an empty name is refused by Google, not by Python."""
    value = args.get(name)
    if value is None or value == "":
        raise errors.InvalidArgument(f"{name} is required")
    return value


def crc32c(data):
    """CRC-32C, the checksum Secret Manager and KMS requests and replies carry. Why computed: a wrong one sent by the
    code must be refused, as at Google."""
    crc = 0xFFFFFFFF
    for byte in data:
        crc ^= byte
        for _ in range(8):
            crc = (crc >> 1) ^ (0x82F63B78 & -(crc & 1))
    return crc ^ 0xFFFFFFFF
