"""Which calls of `katta.gcp` name a part, for the arrow check and the wrong-cloud build error (wiring.py).

Why its own file and not in cloud/gcp/: the check before a run reads it and must load no library code.

Why this shape: Google's clients are cheap and name nothing; the resource is named later, by a `bucket(...)` call, a
`..._path(...)` helper or the resource's full name in text ("projects/p/topics/orders"). Those three are what is read.
"""

import ast
import re
from urllib.parse import urlsplit

# method -> (client, position, keyword of the name, whether the name must be text). Why some need not be: they also
# take a bucket object, whose name was read where it was made.
_METHODS = {"bucket": ("blob", 0, "bucket_name", True), "lookup_bucket": ("blob", 0, "bucket_name", True),
            "get_bucket": ("blob", 0, "bucket_or_name", False), "list_blobs": ("blob", 0, "bucket_or_name", False),
            "generate_signed_post_policy_v4": ("blob", 0, "bucket_name", True),
            "topic_path": ("topic", 1, "topic", True), "subscription_path": ("subscription", 1, "subscription", True),
            "queue_path": ("queue", 2, "queue", True), "task_path": ("queue", 2, "queue", True),
            "job_path": ("job", 2, "job", True), "channel_path": ("topic", 2, "channel", True),
            "message_bus_path": ("topic", 2, "message_bus", True),
            "channel_connection_path": ("topic", 2, "channel_connection", True),
            "table": ("table", 0, "table_id", True), "get_table": ("table", 1, "table_id", True),
            "database": ("spanner", 0, "database_id", True),
            "serving_config_path": ("datastore", 2, "data_store", True),
            "data_store_path": ("datastore", 2, "data_store", True),
            "branch_path": ("datastore", 2, "data_store", True),
            "secret_path": ("secrets_manager", 1, "secret", True),
            "secret_version_path": ("secrets_manager", 1, "secret", True),
            "crypto_key_path": ("secrets_manager", 3, "crypto_key", True),
            "crypto_key_version_path": ("secrets_manager", 3, "crypto_key", True),
            "workflow_path": ("workflow", 2, "workflow", True), "execution_path": ("workflow", 2, "workflow", True)}
# Why: what a file that uses Bigtable imports; `table(...)` is too plain a word to be read without it
_BIGTABLE = frozenset(("bigtable", "data", "BigtableDataClient"))
# Why: what a file that uses Spanner imports; `.database(...)` is read only there
_SPANNER = frozenset(("spanner", "spanner_v1"))
# Why: `storage.Bucket(client, "name")` names a bucket too
_CLASSES = {"Bucket": ("blob", 1, "name", True)}
# Why: these take a "gs://bucket/object" URL; an object in its place was checked where it was made
_URL_CALLS = frozenset(("from_string", "from_uri", "download_blob_to_file"))
# Why: a full resource name in text is how copied code often names a topic or queue without the helper
_RESOURCE = re.compile(r"^projects/[^/]+(?:/locations/[^/]+)?(?:/collections/[^/]+)?(?:/keyRings/[^/]+)?/(topics|subscriptions|queues|"
                       r"jobs|channels|messageBuses|channelConnections|dataStores|engines|secrets|cryptoKeys|workflows)/([^/]+)")
_COLLECTIONS = {"topics": "topic", "subscriptions": "subscription", "queues": "queue", "jobs": "job",
                "channels": "topic", "messageBuses": "topic", "channelConnections": "topic", "dataStores": "datastore",
                "engines": "datastore", "secrets": "secrets_manager", "cryptoKeys": "secrets_manager",
                "workflows": "workflow"}
# Why the SDK's own word for a client that names no database
_DEFAULT = "(default)"
# Why a character no name holds: it marks the part of an f-string that is only known while running
_UNKNOWN = "\x00"


def _text(node, consts):
    """A string as far as it is known before running; unknown pieces become _UNKNOWN. None for no string at all."""
    if isinstance(node, ast.Constant):
        return node.value if isinstance(node.value, str) else None
    if isinstance(node, ast.Name):
        return consts.get(node.id)
    if isinstance(node, ast.JoinedStr):
        return "".join(_text(v.value if isinstance(v, ast.FormattedValue) else v, consts) or _UNKNOWN
                       for v in node.values)
    return None


# Why: a name with an unknown piece cannot be checked, so it counts as not given
def _known(text):
    return None if text is None or _UNKNOWN in text else text


def call(node, names, consts):
    """(client, the name as text or None, the call as written) of one call, or None. `names`: local name -> what it
    imports from katta.gcp."""
    func = node.func
    # Why at the client: a Firestore client is bound to one database, which is the part; its later calls go there
    if isinstance(func, ast.Attribute) and func.attr == "Client" and isinstance(func.value, ast.Name) \
            and names.get(func.value.id) in ("firestore", "firestore_v1"):
        given = next((k.value for k in node.keywords if k.arg == "database"), None)
        if given is None or isinstance(given, ast.Constant) and given.value is None:
            return "database", _DEFAULT, "firestore.Client"
        return "database", _known(_text(given, consts)), "firestore.Client"
    if isinstance(func, ast.Name):
        how = names.get(func.id)
        found = _CLASSES.get(how)
    elif isinstance(func, ast.Attribute):
        how = func.attr
        if how in _URL_CALLS:
            url = _text(node.args[0], consts) if node.args else None
            if url is None or not url.startswith("gs://"):
                return None
            return "blob", _known(url[5:].partition("/")[0]), how
        found = _METHODS.get(how) or _CLASSES.get(how)
    else:
        return None
    if found is None:
        return None
    client, at, keyword, needed = found
    # Why: `bucket` is also an ordinary word (a rate limiter's token bucket), so it is read as Cloud Storage's only in
    # a file that imports `storage`, and never as a method of the reader's own class (`self.bucket(key)`)
    own = isinstance(func, ast.Attribute) and isinstance(func.value, ast.Name) and func.value.id in ("self", "cls")
    if client == "blob" and (own or "storage" not in names.values()):
        return None
    if client == "table" and (own or not _BIGTABLE & set(names.values())):
        return None
    if client == "spanner" and (own or not _SPANNER & set(names.values())):
        return None
    arg = node.args[at] if len(node.args) > at else next((k.value for k in node.keywords if k.arg == keyword), None)
    if arg is None:
        return None
    name = _known(_text(arg, consts))
    return None if name is None and not needed else (client, name, how)


def resource_names(tree, consts):
    """(client, name or None, node) of every full resource name written in the module's text."""
    seen = set()
    for node in ast.walk(tree):
        if not isinstance(node, (ast.JoinedStr, ast.Constant)) or id(node) in seen:
            continue
        if isinstance(node, ast.JoinedStr):
            # Why marked: the pieces of an f-string are walked again on their own
            seen.update(id(v) for v in node.values)
        found = _RESOURCE.match(_text(node, consts) or "")
        if found:
            yield _COLLECTIONS[found.group(1)], _known(found.group(2)), node


# ---- the part an HTTP URL names ---------------------------------------------------------------------------------------
def url_split(url):
    """(host, path with query) of an http(s) URL."""
    pieces = urlsplit(url)
    host = pieces.netloc.rsplit("@", 1)[-1].split(":", 1)[0]
    return host, (pieces.path or "/") + (f"?{pieces.query}" if pieces.query else "")


def url_target(url, is_part):
    """(part, path) a task's URL names, or None. The host is the part's name, or its first label is; a
    cloudfunctions.net URL names the function by its first path segment. Why here: the client and the arrow check must
    read a URL the same way."""
    host, path = url_split(url)
    if is_part(host):
        return host, path
    if host.endswith(".cloudfunctions.net"):
        name = path.lstrip("/").split("/", 1)[0].split("?", 1)[0]
        return (name, path[len(name) + 1:] or "/") if is_part(name) else None
    label = host.split(".", 1)[0]
    return (label, path) if is_part(label) else None


def task_urls(tree, consts):
    """(URL as far as it is known, node) of every `url=` keyword and "url" key in the module."""
    for node in ast.walk(tree):
        if isinstance(node, ast.keyword) and node.arg == "url":
            values = (node.value,)
        elif isinstance(node, ast.Dict):
            values = tuple(v for k, v in zip(node.keys, node.values) if isinstance(k, ast.Constant) and k.value == "url")
        else:
            continue
        for value in values:
            text = _text(value, consts)
            if text is not None and text.startswith(("http://", "https://")):
                # Why cut at the first unknown piece: the host and the first segment are what name the part
                yield text.split(_UNKNOWN, 1)[0], value


# ---- calls that name no part -------------------------------------------------------------------------------------------
# method -> (what one of which must be imported, client). Why: these calls reach the account's only part of a kind
ACCOUNT = {}
KINDS = {}


# Why: these are functions of a module, so the receiver must be that module (`send` is too common a word without it)
_ON_MODULE = frozenset(("notify", "identity"))


def _account(client, kind, imports, methods):
    """One service's nameless calls. Why one maker: each service names the same four things."""
    KINDS[client] = kind
    for method in methods.split():
        ACCOUNT[method] = (frozenset(imports.split()), client)


# Why: the dataset in a table id or in SQL ("project.dataset.table"), which names the warehouse part
_IN_SQL = re.compile(r"\b(?:from|join|into)\s+`?(?:[\w\x00-]+`?\.`?)?([\w-]+)`?\.`?\w+", re.I)
_TABLE_ID = re.compile(r"^(?:[\w\x00-]+[.:])?([\w-]+)\.[\w\x00$-]+$")


def _hint(node, client, consts):
    """The name of what a nameless call reaches, when its text has it: a dataset, a model or an index."""
    values = [*node.args, *(k.value for k in node.keywords)]
    if client == "warehouse":
        for text in (_text(v, consts) for v in values):
            found = text and (_TABLE_ID.match(text) or _IN_SQL.search(text))
            if found:
                return _known(found[1])
        return None
    wanted = {"ml_model": ("model", "endpoint"), "vector": ("index", "index_endpoint")}.get(client, ())
    named = [k.value for k in node.keywords if k.arg in wanted]
    for value in values:
        if isinstance(value, ast.Dict):
            named += [v for k, v in zip(value.keys, value.values)
                      if isinstance(k, ast.Constant) and k.value in wanted]
    for text in (_text(v, consts) for v in named):
        if text:
            return _known(text.rsplit("/", 1)[-1])
    return None


def account_call(node, names, consts):
    """[(client, method, the name its text has or None)] of a call that names nothing, for a file that imports its library. `names`: local name ->
    what it imports."""
    func = node.func
    if not isinstance(func, ast.Attribute) or func.attr not in ACCOUNT:
        return []
    if isinstance(func.value, ast.Name) and func.value.id in ("self", "cls"):
        return []
    imports, client = ACCOUNT[func.attr]
    if client in _ON_MODULE:
        on = func.value
        module = names.get(on.id) if isinstance(on, ast.Name) else on.attr if isinstance(on, ast.Attribute) else None
        return [(client, func.attr, None)] if module in imports else []
    return [(client, func.attr, _hint(node, client, consts))] if imports & set(names.values()) else []


_account("warehouse", "data-warehouse", "bigquery",
         "query query_and_wait insert_rows_json insert_rows load_table_from_json list_rows")
_account("notify", "notification", "messaging",
         "send send_each send_each_for_multicast send_each_async send_each_for_multicast_async")
_account("ml_model", "ml-model", "genai aiplatform_v1",
         "generate_content send_message count_tokens predict")
_account("monitoring", "monitoring", "logging monitoring_v3 trace_v1 trace_v2",
         "logger log_text log_struct create_time_series list_time_series patch_traces batch_write_spans create_span")
_account("vector", "vector-database", "aiplatform_v1",
         "upsert_datapoints remove_datapoints find_neighbors read_index_datapoints")
_account("identity", "identity", "auth",
         "create_user get_user get_user_by_email get_user_by_phone_number update_user set_custom_user_claims "
         "delete_user delete_users list_users get_users verify_id_token revoke_refresh_tokens")


# ---- who holds a name -------------------------------------------------------------------------------------------------
def _of(kind, attr):
    return lambda world, name: [n for n, p in world.parts_of_kind(kind) if name in getattr(p, attr)]


def _subscriptions(world, name):
    """A subscription the file declares under its topic: `- pull: name` (parts/pubsub.py)."""
    return [n for n, p in world.parts_of_kind("pubsub")
            if any(s.store is not None and s.to == name for t in p.topics.values() for s in t.subs)]


def _databases(world, name):
    """A database is a document part, found by its name, also written with hyphens. The default one is the first
    Google Cloud document part, as in the client."""
    parts = [n for n, _ in world.parts_of_kind("document-database")]
    if name == _DEFAULT:
        return [n for n in parts if world.provider_of(n) in (None, "gcp")][:1]
    return [n for n in parts if name in (n, n.replace("_", "-"))]


def _spanner(world, name):
    """A Spanner database is a SQL part, or a graph part for Spanner Graph, found by its name, also written with
    hyphens."""
    every = [*world.parts_of_kind("sql-database"), *world.parts_of_kind("graph-database")]
    return [n for n, _ in every if name in (n, n.replace("_", "-"))]


def _datastore(world, name):
    """An Agent Search data store is an index of a search part, also written with hyphens."""
    return [n for n, p in world.parts_of_kind("search-engine") if name in p.indexes or name.replace("-", "_") in p.indexes]


def _jobs(world, name):
    """A Cloud Scheduler job is a schedule of a scheduler part's file."""
    return [n for n, p in world.parts_of_kind("scheduler") if any(s == name for s, _, _ in p.targets())]


NOUNS = {"blob": "bucket", "topic": "topic", "subscription": "subscription", "queue": "queue", "job": "job",
         "database": "database", "table": "table", "spanner": "database", "datastore": "data store",
         "secrets_manager": "secret", "workflow": "workflow"}
OWNERS = {"blob": _of("object-storage", "buckets"), "topic": _of("pubsub", "topics"), "subscription": _subscriptions,
          "queue": _of("queue", "queues"), "job": _jobs, "database": _databases,
          "table": _of("wide-column-database", "tables"), "spanner": _spanner,
          "datastore": _datastore, "secrets_manager": _of("secrets", "_secrets"),
          "workflow": lambda world, name: [n for n, _ in world.parts_of_kind("workflow")
                                           if n in (name, name.replace("-", "_"))]}
# Why: the generic client a wrong-provider message names; a scheduler has none
GENERIC = {"blob": "blob", "topic": "topic", "subscription": "topic", "queue": "queue", "job": None,
           "database": "docs", "table": "cql", "spanner": "sql", "datastore": "search",
           "secrets_manager": "secrets_manager", "workflow": "workflow"}
