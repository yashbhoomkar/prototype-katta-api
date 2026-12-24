"""Which calls of the later `katta.azure` libraries name a part, for the arrow check and the wrong-cloud build error
(wiring.py). Why its own file and not in cloud/azure/: the check before a run reads it and must load no library code.

Why two shapes: some calls name what they use (`get_secret("name")`), and some clients are made for one resource, whose
name is the first label of their address or a keyword (`https://name.webpubsub.azure.com`, `share_name="name"`).
"""

import ast
import re

_UNKNOWN = "(not written out)"


def label(text):
    """The resource a URL, a connection string or a plain name means. Why one function: the client at run time and the
    check before a run must pick the same part."""
    if not isinstance(text, str):
        return text
    found = re.search(r"(?i)\bserver=(?:tcp:)?([^;.,]+)", text) or re.search(r"(?:https?|sb|tcp):(?://)?([^/;:.,]+)", text)
    return found[1] if found else text


# method -> (classes of which one must be imported, client, position of the name, its keyword)
NAMED = {}
# class -> (client, position of the address or name, its keyword); from_connection_string uses the first argument
CLASSES = {}
# method -> (class -> client) for calls that name nothing: every part ("every") or the account's first
ACCOUNT = {}
NOUNS = {}
# client -> (part kind, attribute that holds the names, or None: the part is named, and with one part any name means it)
_OWNS = {}
# client -> the generic client a wrong-cloud message names
GENERIC = {}


def _held(kind, attr):
    """Who holds a name: the parts whose `attr` has it, else the part of that name, or the only one."""
    def owners(world, name):
        parts = world.parts_of_kind(kind)
        if attr is not None:
            return [n for n, p in parts if name in getattr(p, attr)]
        plain = str(name).replace("-", "_")
        return [n for n, _ in parts if n in (name, plain)] or ([parts[0][0]] if len(parts) == 1 else [])

    return owners


def _add(client, kind, noun, attr=None, generic=None, named=(), classes=(), account=()):
    """One service's rows. Why a function: each service names the same four things."""
    NOUNS[client] = noun
    _OWNS[client] = (kind, attr)
    GENERIC[client] = generic or client
    for methods, cls, at, keyword in named:
        for method in methods.split():
            NAMED[method] = (frozenset(cls.split()), client, at, keyword)
    for cls, at, keyword in classes:
        for one in cls.split():
            CLASSES[one] = (client, at, keyword)
    for methods, cls, every in account:
        for method in methods.split():
            ACCOUNT[method] = ({one: client for one in cls.split()}, every)


def owners():
    """client -> who holds a name."""
    return {client: _held(*what) for client, what in _OWNS.items()}


def kinds():
    """client -> part kind, for calls that name nothing."""
    return {client: what[0] for client, what in _OWNS.items()}


def _text(node, consts):
    """A name written out, or a module constant; None for one only known while running."""
    if isinstance(node, ast.Constant):
        return node.value if isinstance(node.value, str) else None
    if isinstance(node, ast.JoinedStr) and node.values and isinstance(node.values[0], ast.Constant):
        head = str(node.values[0].value)
        return head if label(head) != head else None
    return consts.get(node.id) if isinstance(node, ast.Name) else None


# A method that hands out another client -> its class. Why: account calls are made on these too
_HANDED_OUT = {"get_database_client": "DatabaseProxy", "create_database": "DatabaseProxy",
               "create_database_if_not_exists": "DatabaseProxy", "get_container_client": "ContainerClient",
               "get_blob_client": "BlobClient"}


def client_made(names):
    """For receivers.Holds: the class of the client a call makes, `X(...)`, `X.from_...(...)` or handed out."""
    def make(node, holds):
        func = node.func
        if isinstance(func, ast.Name):
            return names.get(func.id)
        if not isinstance(func, ast.Attribute):
            return None
        if func.attr.startswith("from_") and isinstance(func.value, ast.Name):
            return names.get(func.value.id)
        return _HANDED_OUT.get(func.attr)

    return make


def call(node, names, consts, holds):
    """(client, the name or None, the call as written) of one call to these libraries, or None."""
    func = node.func
    keywords = {k.arg: k.value for k in node.keywords}
    imported = set(names.values())
    if isinstance(func, ast.Name):
        how, cls, made = func.id, names.get(func.id), None
    elif isinstance(func, ast.Attribute):
        how, made = func.attr, func.value
        cls = names.get(made.id) if isinstance(made, ast.Name) else None
    else:
        return None
    # Why: a Kusto builder is made by one of its `with_..._authentication(url)` methods
    if cls == "KustoConnectionStringBuilder" and how.startswith("with_"):
        how = "from_connection_string"
    # Why: pyodbc names its server in the connection string it is opened with
    if cls == "pyodbc" and how == "connect":
        cls, how = "pyodbc.connect", "from_connection_string"
    if how == "from_connection_string" or (isinstance(func, ast.Name) and cls in CLASSES):
        if cls not in CLASSES:
            return None
        client, at, keyword = CLASSES[cls]
        # Why not for a share: its connection string names the account, and the share is the next argument
        if how == "from_connection_string" and client != "files":
            at = 0
        arg = node.args[at] if at is not None and len(node.args) > at else keywords.get(keyword)
        if arg is None and keyword == "base_url":
            arg = keywords.get("azure_endpoint")
        if arg is None and keyword is not None:
            arg = keywords.get("conn_str") or keywords.get("connection_string")
        # Why a marker and not None: a client made with its address in a variable still works with one part
        text = None if arg is None else _text(arg, consts)
        if text is not None and "/keys/" in text:
            return client, text.split("/keys/", 1)[1].split("/")[0], how
        return client, _UNKNOWN if text is None else label(text), how
    # Why by the group: `run` and `get` are too common to know by their name alone
    if (isinstance(made, ast.Attribute) and made.attr in _WORKFLOW_GROUPS and "LogicManagementClient" in imported):
        arg = node.args[1] if len(node.args) > 1 else keywords.get("workflow_name")
        if arg is None:
            return None
        text = _text(arg, consts)
        return "workflow", None if text is None else label(text), how
    found = NAMED.get(how)
    # Why only on such a client: `repo.get_secret(...)` or `self.get_secret(...)` is the reader's own wrapper
    if found is not None and made is not None and found[0] & holds.of(made):
        _, client, at, keyword = found
        arg = node.args[at] if len(node.args) > at else keywords.get(keyword)
        if arg is None:
            return None
        text = _text(arg, consts)
        return client, None if text is None else label(text), how
    return None


def account_call(node, holds):
    """[(client, every, method)] of a call that names nothing."""
    how = node.func.attr if isinstance(node.func, ast.Attribute) else None
    if how not in ACCOUNT:
        return []
    classes, every = ACCOUNT[how]
    return [(client, every, how) for client in sorted({classes[c] for c in holds.of(node.func.value) if c in classes})]


_add("secrets_manager", "secrets", "secret", attr="_secrets",
     named=[("get_secret set_secret update_secret_properties list_properties_of_secret_versions begin_delete_secret "
             "get_deleted_secret purge_deleted_secret begin_recover_deleted_secret", "SecretClient", 0, "name"),
            ("get_key", "KeyClient", 0, "name"),
            ("get_cryptography_client", "KeyClient", 0, "key_name")],
     account=[("list_properties_of_secrets", "SecretClient", True)])
# Why apart: a CryptographyClient is made for one key, named in its id
CLASSES["CryptographyClient"] = ("secrets_manager", 0, "key")


_add("ml_model", "ml-model", "model",
     classes=[("OpenAI AzureOpenAI", None, "base_url"), ("ChatCompletionsClient EmbeddingsClient "
              "ImageEmbeddingsClient AIProjectClient", 0, "endpoint")])


_add("realtime", "realtime-gateway", "realtime gateway", classes=[("WebPubSubServiceClient", 0, "endpoint")])


_add("notify", "notification", "sender", classes=[("EmailClient SmsClient", 0, "endpoint")])


_add("monitoring", "monitoring", "workspace", classes=[("LogsIngestionClient", 0, "endpoint")],
     named=[("query_workspace", "LogsQueryClient", 0, "workspace_id")])


_add("timeseries", "time-series-database", "time-series database",
     classes=[("KustoConnectionStringBuilder", 0, "connection_string")])


_add("warehouse", "data-warehouse", "warehouse", classes=[("pyodbc.connect", 0, "connection_string")])


_add("files", "file-storage", "file share",
     classes=[("ShareClient ShareDirectoryClient ShareFileClient", 1, "share_name")],
     named=[("get_share_client", "ShareServiceClient", 0, "share")])


# Why its own rule in call(): LogicManagementClient names the workflow in each call of these groups
_WORKFLOW_GROUPS = ("workflow_triggers", "workflow_runs", "workflow_run_actions")
_add("workflow", "workflow", "workflow")
