"""Which calls of `katta.aws` name a part, for the arrow check and the wrong-cloud build error (wiring.py).

Why its own file and not in cloud/aws/: the check before a run reads it and must load no library code.

Why keywords first: boto3 names the resource on the call (`Bucket="x"`), whatever the client is called, so one table of
keywords covers every operation; the positional forms are the resources and the managed transfers.

A service is added by naming its keyword (and what the value is called) in _KEYWORDS, its resource factories and
positional calls in _METHODS, and who holds the name in OWNERS.
"""

import ast
import re

# keyword -> client. Why CopySource too: a copy reads another bucket, which needs its own arrow
_KEYWORDS = {"Bucket": "blob", "TableName": "kv", "QueueUrl": "queue", "QueueName": "queue", "TopicArn": "topic",
             "FunctionName": "function", "EventBusName": "topic",
             "StreamName": "stream", "StreamARN": "stream", "DistributionId": "cdn",
             # the managed services (secrets and keys share the secret store)
             "SecretId": "secrets_manager", "KeyId": "secrets_manager", "SourceKeyId": "secrets_manager",
             "DestinationKeyId": "secrets_manager", "stateMachineArn": "workflow", "executionArn": "workflow", "UserPoolId": "identity", "ClientId": "identity", "modelId": "ml_model", "EndpointName": "ml_model", "Namespace": "monitoring", "logGroupName": "monitoring", "FromEmailAddress": "notify", "Source": "notify", "OriginationIdentity": "notify", "indexName": "vector", "WorkGroup": "warehouse", "WorkgroupName": "warehouse", "ClusterIdentifier": "warehouse"}
# Why: these hold the name inside them (an ARN or a URL), which ends with it
_CUT = {"FunctionName": lambda text: text.split(":function:", 1)[-1].split(":")[0],
        "EventBusName": lambda text: text.rsplit("event-bus/", 1)[-1],
        "StreamARN": lambda text: text.rsplit("/", 1)[-1],
        "TableName": lambda text: text.split("table/", 1)[-1].split("/")[0] if text.startswith("arn:") else text,
        "QueueUrl": lambda text: text.rstrip("/").rsplit("/", 1)[-1],
        "url": lambda text: text.rstrip("/").rsplit("/", 1)[-1],
        "stateMachineArn": lambda text: text.rsplit(":", 1)[-1],
        "executionArn": lambda text: (text.split(":") * 2)[-2],
        "UserPoolId": lambda text: _REGION.sub("", text),
        "ClientId": lambda text: text,
        "logGroupName": lambda text: text.rsplit("/", 1)[-1],
        "TopicArn": lambda text: text.rsplit(":", 1)[-1], "arn": lambda text: text.rsplit(":", 1)[-1],
        "SecretId": lambda text: text.split(":secret:", 1)[-1].removesuffix("-AbCdEf"),
        "KeyId": lambda text: _key(text), "SourceKeyId": lambda text: _key(text),
        "DestinationKeyId": lambda text: _key(text)}
# Why: a KeyId is the name, `alias/name` or the ARN of either
def _key(text):
    text = text.split(":", 5)[-1] if text.startswith("arn:") else text
    return text.removeprefix("alias/").removeprefix("key/")


_REGION = re.compile(r"^[a-z]{2}-[a-z]+-\d_")


# Why apart from _KEYWORDS: `Name` means a schedule only on these calls
_SCHEDULES = frozenset(("get_schedule", "update_schedule", "delete_schedule"))
# method -> (client, the boto3 services that have it). Why: these may name nothing, so they reach every part of the
# kind, but only on a client of that service: `repo.delete_user(id)` is the reader's own, and DynamoDB has its own
# `execute_statement`
def _by_service(client, services, methods):
    return {m: (client, frozenset(services.split())) for m in methods.split()}


_LISTS = {**_by_service("queue", "sqs", "list_queues"), **_by_service("topic", "sns", "list_topics list_subscriptions"),
          **_by_service("scheduler", "scheduler", "list_schedules"), **_by_service("stream", "kinesis", "list_streams"),
          **_by_service("warehouse", "athena", "start_query_execution"),
          **_by_service("warehouse", "redshift-data", "execute_statement"),
          **_by_service("notify", "ses sesv2", "send_email"),
          **_by_service("notify", "pinpoint-sms-voice-v2", "send_text_message"),
          **_by_service("monitoring", "cloudwatch", "get_metric_data list_metrics describe_alarms"),
          **_by_service("monitoring", "logs", "describe_log_groups"),
          **_by_service("monitoring", "xray", "put_trace_segments put_telemetry_records"),
          **_by_service("identity", "cognito-idp", "global_sign_out change_password delete_user update_user_attributes"),
          **_by_service("secrets_manager", "secretsmanager", "list_secrets batch_get_secret_value")}


def client_made(consts):
    """For receivers.Holds: the service of `boto3.client("x")` or `.resource("x")`, however boto3 or a session is
    held."""
    def make(node, holds):
        func = node.func
        if not (isinstance(func, ast.Attribute) and func.attr in ("client", "resource")):
            return None
        arg = node.args[0] if node.args else next((k.value for k in node.keywords if k.arg == "service_name"), None)
        return None if arg is None else _text(arg, consts)

    return make
# Why skipped when made while running: a queue URL comes from get_queue_url, get_queue_by_name or list_queues, and the
# arrow is checked there
_GIVEN = ("QueueUrl", "url")
# Why: batches and transactions name their tables inside these
_NESTED = ("RequestItems", "TransactItems", "Entries")
# method -> (client, position of the name, its keyword, fewest positional arguments for that position to mean it). Why
# the last: `client.upload_fileobj(f, "bucket", "key")` has the bucket second, `bucket.upload_fileobj(f, "key")` has not
_METHODS = {"Bucket": ("blob", 0, "name", 1), "Object": ("blob", 0, "bucket_name", 2),
            "ObjectSummary": ("blob", 0, "bucket_name", 2), "upload_file": ("blob", 1, "Bucket", 3),
            "upload_fileobj": ("blob", 1, "Bucket", 3), "download_file": ("blob", 0, "Bucket", 3),
            "download_fileobj": ("blob", 0, "Bucket", 3), "copy": ("blob", 1, "Bucket", 3),
            "generate_presigned_post": ("blob", 0, "Bucket", 2), "Table": ("kv", 0, "name", 1), "Queue": ("queue", 0, "url", 1), "Topic": ("topic", 0, "arn", 1)}


def _text(node, consts):
    """A name written out, or a module constant; None for one only known while running."""
    if isinstance(node, ast.Constant):
        return node.value if isinstance(node.value, str) else None
    return consts.get(node.id) if isinstance(node, ast.Name) else None


def _named(keyword, node, consts):
    """The resource a keyword's value names, cut out of its ARN or URL."""
    # Why the last piece of an f-string: f".../{account}/orders" writes the name out
    if isinstance(node, ast.JoinedStr) and keyword in _CUT and node.values and isinstance(node.values[-1], ast.Constant):
        tail = str(node.values[-1].value)
        if "/" in tail or ":" in tail:
            return tail.rsplit("/" if "/" in tail else ":", 1)[-1]
    text = _text(node, consts)
    cut = _CUT.get(keyword)
    return text if text is None or cut is None else cut(text)


def _inside(node, consts, how):
    """The calls of a batch or a transaction: the keys of RequestItems, and every TableName written inside."""
    for part in ast.walk(node):
        if isinstance(part, ast.Dict):
            for key, value in zip(part.keys, part.values):
                if isinstance(key, ast.Constant) and key.value in ("TableName", "EventBusName"):
                    yield _KEYWORDS[key.value], _named(key.value, value, consts), how


# Why: the managed transfers whose resource form, with ExtraArgs written by position, is as long as the client form
_TRANSFERS = frozenset(("upload_file", "upload_fileobj", "download_file", "download_fileobj", "copy"))


def _is_resource(node, bound, seen=()):
    """Whether an expression is a Bucket or Object resource (True), a client (False) or unknown (None)."""
    if isinstance(node, ast.Call) and isinstance(node.func, ast.Attribute):
        return True if node.func.attr in ("Bucket", "Object") else False if node.func.attr == "client" else None
    if not isinstance(node, ast.Name) or node.id in seen:
        return None
    found = {None if v is None else _is_resource(v, bound, (*seen, node.id)) for v in bound.get(node.id, ())}
    return found.pop() if len(found) == 1 else None


def _resource_transfer(node, bound):
    """Why both tests: the receiver says it when it is bound in this file; a bucket passed in as a parameter is known
    only by a dict in ExtraArgs' place, which the client form never has there."""
    known = _is_resource(node.func.value, bound) if isinstance(node.func, ast.Attribute) else None
    if known is not None:
        return known
    third = node.args[2]
    values = bound.get(third.id, ()) if isinstance(third, ast.Name) else (third,)
    return bool(values) and all(isinstance(v, ast.Dict) for v in values)


def calls(node, names, consts, bound, holds):
    """[(client, the name as text or None, the call as written)] of one call. `names`: local name -> what it imports
    from katta.aws; `holds`: which names hold a client of which service."""
    func = node.func
    how = func.attr if isinstance(func, ast.Attribute) else func.id if isinstance(func, ast.Name) else None
    if how is None:
        return []
    out, keywords = [], {k.arg: k.value for k in node.keywords}
    for keyword, client in _KEYWORDS.items():
        if keyword in keywords:
            name = _named(keyword, keywords[keyword], consts)
            # Why: Timestream also says TableName, and its table is a bucket of the time-series part
            if how == "write_records" and keyword == "TableName":
                client = "timeseries"
            if name is not None or keyword not in _GIVEN:
                out.append((client, name, how))
    if how in _SCHEDULES and "Name" in keywords:
        name = _named("Name", keywords["Name"], consts)
        if name is not None:
            out.append(("scheduler", name, how))
    # Why every queue: the URLs of a listing can be any of them
    listed = _LISTS.get(how)
    if listed and isinstance(func, ast.Attribute) and listed[1] & holds.of(func.value):
        # Why not every part when a keyword named one (a sender, a workgroup): that one is the part the call reaches
        if not any(client == listed[0] and name is not None for client, name, _ in out):
            from ..wiring import _EVERY
            out.append((listed[0], _EVERY, how))
    # Why: presigned URLs name theirs inside Params
    for where in (keywords.get("Params"), keywords.get("CopySource"),
                  node.args[0] if how == "copy" and len(node.args) >= 3 else None):
        if isinstance(where, ast.Dict):
            for key, value in zip(where.keys, where.values):
                if isinstance(key, ast.Constant) and key.value in _KEYWORDS:
                    out.append((_KEYWORDS[key.value], _named(key.value, value, consts), how))
        elif where is not None and where is keywords.get("CopySource"):
            text = _text(where, consts)
            if text is not None:
                out.append(("blob", text.lstrip("/").partition("/")[0], how))
    for name in _NESTED:
        where = keywords.get(name)
        if name == "RequestItems" and isinstance(where, ast.Dict):
            out += [("kv", _named("TableName", key, consts), how) for key in where.keys if key is not None]
        elif where is not None:
            out += _inside(where, consts, how)
    found = _METHODS.get(how)
    # Why never on the reader's own objects: `self.copy(...)` or `self.Object(...)` is theirs
    own = isinstance(func, ast.Attribute) and isinstance(func.value, ast.Name) and func.value.id in ("self", "cls")
    if found is None or own or "boto3" not in names.values():
        return out
    # Why nothing to add: a resource's bucket was named where the resource was made
    if how in _TRANSFERS and len(node.args) >= 3 and _resource_transfer(node, bound):
        return out
    client, at, keyword, fewest = found
    if keyword in _KEYWORDS:
        arg = None   # already read above
    else:
        arg = keywords.get(keyword)
    if arg is None and len(node.args) >= fewest:
        arg = node.args[at]
    if arg is not None:
        name = _named(keyword, arg, consts)
        if name is not None or keyword not in _GIVEN:
            out.append((client, name, how))
    return out


# ---- who holds a name -------------------------------------------------------------------------------------------------
def _of(kind, attr):
    return lambda world, name: [n for n, p in world.parts_of_kind(kind) if name in getattr(p, attr)]


NOUNS = {"blob": "bucket", "kv": "table", "queue": "queue", "topic": "topic", "function": "function",
         "scheduler": "schedule", "stream": "stream", "cdn": "distribution", "secrets_manager": "secret"}
NOUNS["workflow"] = "state machine"
NOUNS["identity"] = "user pool"
NOUNS["ml_model"] = "model"
NOUNS["monitoring"] = "namespace or log group"
NOUNS["notify"] = "sender"
NOUNS["vector"] = "vector index"
NOUNS["timeseries"] = "time-series table"
NOUNS["warehouse"] = "warehouse"
OWNERS = {"blob": _of("object-storage", "buckets"), "kv": _of("key-value-store", "tables"), "queue": _of("queue", "queues"),
          "topic": _of("pubsub", "topics"), "stream": _of("event-stream", "topics"),
          "secrets_manager": _of("secrets", "_secrets"),
          # Why by part name: a function's name is its part's
          "cdn": lambda world, name: [n for n, _ in world.parts_of_kind("cdn") if n == name],
          "function": lambda world, name: [n for n, _ in world.parts_of_kind("function") if n == name],
          "scheduler": lambda world, name: [n for n, p in world.parts_of_kind("scheduler")
                                            if any(s == name for s, _, _ in p.targets())]}
# Why: a state machine, a user pool or a model is named after its part
def _itself(kind):
    return lambda world, name: [n for n, _ in world.parts_of_kind(kind) if n == name]


OWNERS["workflow"] = _itself("workflow")


# Why: a user pool's ids and a model's name are made by AWS at work; with one such part any name means it
def _named_or_only(kind):
    def owners(world, name):
        parts = [n for n, _ in world.parts_of_kind(kind)]
        return [n for n in parts if n == name] or (parts if len(parts) == 1 else [])

    return owners


OWNERS["identity"] = _named_or_only("identity")
OWNERS["ml_model"] = _named_or_only("ml-model")
OWNERS["monitoring"] = _named_or_only("monitoring")
OWNERS["notify"] = _named_or_only("notification")
OWNERS["vector"] = _of("vector-database", "collections")
OWNERS["timeseries"] = _of("time-series-database", "buckets")
OWNERS["warehouse"] = _named_or_only("data-warehouse")
# Why empty: the generic client of each has the client's own key (`blob`)
GENERIC = {"function": None, "scheduler": None, "cdn": None}
