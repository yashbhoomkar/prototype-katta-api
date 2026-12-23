"""Stage 2, wiring (21-JUDGE-REWRITE.md section 7.1, 23-LLD-JUDGE-PLAN.md section 4): the calls the reader's code makes
to other parts, and the names the parts' files give each other, must follow arrows of the canvas.

Why in Python: the calls are found in the reader's syntax tree, with the same `ast` the sandbox checks it with, and a
name such as `kv("sessions")` or `queue("orders")` names a table or a queue, which only the built parts can turn into
the part that holds it. The checks the parts make themselves when they are built (a load balancer's `forward_to`, a
DNS record, a scheduler's target that is not on the canvas) are already in the world's part errors with the rule
"wiring"; this file adds what no part can see alone.

Every finding is {file, line, column, rule: "wiring", message, arrow?}; `arrow` is {from, to} when drawing that arrow
fixes it, so the screen can offer it.
"""

import ast

from .clients.http import HTTP_KINDS
from .cloud import CLOUD_NAMES, topic_of, wrong_provider
from .parts.base import PartConfigError, config_line
from .parts.function import check_queue_timeout
from .parts.queue import find_queues
from .sandbox.core import module_name_for
from .sandbox.rules import CLOUD_MODULES, PUBLIC_CLIENTS
from .timeline import _source_of

# Why these kinds: their `<name>.py` is imported and run for the part (world._CODE_KINDS), so their calls are the
# part's calls. A `.py` no code part imports is never run, and its calls reach nothing.
CODE_KINDS = ("server", "function", "worker")


def _text(node, consts):
    """The text a client's first argument names, or None when it is not known before running.

    Why module constants too: `DB = "links_db"` then `sql(DB)` is ordinary code and names the part just as surely.
    """
    if isinstance(node, ast.Constant) and isinstance(node.value, str):
        return node.value
    if isinstance(node, ast.Name):
        return consts.get(node.id)
    return None


def _module_constants(tree):
    """Module-level names bound exactly once, to text. Why once: a name assigned twice may name either part."""
    seen, consts = {}, {}
    for node in tree.body:
        targets = node.targets if isinstance(node, ast.Assign) else [node.target] if isinstance(node, ast.AnnAssign) else []
        for t in targets:
            if isinstance(t, ast.Name):
                seen[t.id] = seen.get(t.id, 0) + 1
                value = node.value
                if isinstance(value, ast.Constant) and isinstance(value.value, str):
                    consts[t.id] = value.value
    return {k: v for k, v in consts.items() if seen[k] == 1}


# Why tables of the SDK calls that name a container or a table: with `katta.azure` those are where a part is chosen, so
# they need the same arrows as `blob(...)` and `kv(...)`. method or class -> (client, position, keyword of the name).
_CLOUD_METHODS = {"get_container_client": ("blob", 0, "container"), "get_blob_client": ("blob", 0, "container"),
                  "get_table_client": ("kv", 0, "table_name"), "get_queue_client": ("queue", 0, "queue"),
                  "get_queue_sender": ("queue", 0, "queue_name"), "get_queue_receiver": ("queue", 0, "queue_name"),
                  "get_topic_sender": ("bus_topic", 0, "topic_name"),
                  "get_subscription_receiver": ("bus_topic", 0, "topic_name"),
                  "list_queue_sessions": ("queue", 0, "queue_name"),
                  "list_subscription_sessions": ("bus_topic", 0, "topic_name")}
# Why None as a position: the name is a keyword only (or comes from an endpoint URL, below)
_CLOUD_CLASSES = {"ContainerClient": ("blob", 1, "container_name"), "BlobClient": ("blob", 1, "container_name"),
                  "TableClient": ("kv", 1, "table_name"), "QueueClient": ("queue", 1, "queue_name"),
                  "EventHubProducerClient": ("stream", 1, "eventhub_name"),
                  "EventHubConsumerClient": ("stream", 1, "eventhub_name"),
                  "BlobCheckpointStore": ("blob", 1, "container_name"),
                  "EventGridPublisherClient": ("topic", None, "namespace_topic"),
                  "EventGridConsumerClient": ("topic", None, "namespace_topic"),
                  "SearchClient": ("index", 1, "index_name")}
# Why: `get_container_client` is both Blob's and Cosmos DB's; the classes a module imports say which it means
_BLOB_CLASSES = frozenset(("BlobServiceClient", "ContainerClient", "BlobClient"))
_COSMOS_CLASSES = frozenset(("CosmosClient", "DatabaseProxy", "ContainerProxy", "PartitionKey", "exceptions"))


def _held(kind, attr):
    """Who holds `name` among the `attr` of the parts of `kind`."""
    return lambda world, name: _owners(world, kind, attr, name)


# Why per cloud: each library calls the thing by its own word, and the same client key may sit on other parts
_AZURE_OWNERS = {"blob": _held("object-storage", "buckets"), "cosmos": _held("document-database", "collections"),
                 "kv": _held("key-value-store", "tables"), "queue": _held("queue", "queues"),
                 "bus_topic": _held("queue", "bus_topics"), "stream": _held("event-stream", "topics"),
                 "topic": _held("pubsub", "topics"), "index": _held("search-engine", "indexes")}
# Why "container": Blob Storage's and Cosmos DB's `get_container_client` look the same, so both are asked
_AZURE_OWNERS["container"] = lambda world, name: (_AZURE_OWNERS["blob"](world, name) +
                                                  _AZURE_OWNERS["cosmos"](world, name))
_AZURE_TABLES = ({"blob": "container", "cosmos": "container", "container": "container", "index": "search index",
                  "kv": "table", "queue": "queue", "bus_topic": "topic", "stream": "event hub", "topic": "topic"},
                 _AZURE_OWNERS, {"bus_topic": "topic", "index": "search"})


def _gcp():
    """Why imported on use: a design that names no cloud library loads nothing of any."""
    from .cloud import gcp_wiring
    return gcp_wiring


def _tables(cloud):
    """(what a finding calls the thing, who holds it, the generic client a wrong-provider message names when that is
    not the client's own key) of one cloud's library."""
    if cloud == "azure":
        return _AZURE_TABLES
    found = _gcp()
    return found.NOUNS, found.OWNERS, found.GENERIC


def _cloud_call(node, names, consts):
    """(client, the name it gives as text or None, the call as written) of one SDK call, or None. `names`: local name
    -> class imported from a cloud library."""
    func = node.func
    keywords = {k.arg: k.value for k in node.keywords}
    if isinstance(func, ast.Name):
        cls, how = names.get(func.id), func.id
    elif isinstance(func, ast.Attribute):
        how = func.attr
        if how in ("from_connection_string", "from_queue_url") and isinstance(func.value, ast.Name):
            cls = names.get(func.value.id)
        elif how in _CLOUD_METHODS:
            # Why two arguments: a container client's get_blob_client(blob) names no container
            if how == "get_blob_client" and "container" not in keywords and \
                    len(node.args) + ("blob" in keywords) < 2:
                return None
            client, at, keyword = _CLOUD_METHODS[how]
            if how == "get_container_client":
                imported = set(names.values())
                blob, cosmos = imported & _BLOB_CLASSES, imported & _COSMOS_CLASSES
                # Why "container" when both or neither are imported: the parts that hold the name decide
                client = "cosmos" if cosmos and not blob else "blob" if blob and not cosmos else "container"
            arg = node.args[at] if len(node.args) > at else keywords.get(keyword)
            return client, None if arg is None else _text(arg, consts), how
        else:
            return None
    else:
        return None
    if cls not in _CLOUD_CLASSES:
        return None
    client, at, keyword = _CLOUD_CLASSES[cls]
    arg = keywords.get(keyword)
    if how == "from_queue_url":
        url = _text(node.args[0], consts) if node.args else None
        return client, None if url is None else url.split("?")[0].rstrip("/").rsplit("/", 1)[-1], how
    if how == "from_connection_string" and client == "stream":
        # Why the keyword or EntityPath only: the second position of the consumer's is its consumer group
        conn = _text(node.args[0], consts) if arg is None and node.args else None
        if conn is not None and "EntityPath=" in conn:
            return client, conn.split("EntityPath=", 1)[1].split(";")[0], how
        return client, None if arg is None else _text(arg, consts), how
    if at is None:
        if arg is not None:
            return client, _text(arg, consts), how
        url = _text(node.args[0], consts) if node.args else None
        return client, None if url is None else topic_of(url, None), how
    if arg is None and len(node.args) > at:
        arg = node.args[at]
    return client, None if arg is None else _text(arg, consts), how


def scan_module(source, local_modules):
    """(calls, imports) of one reader module: calls as (client, name or None, line, column, cloud or None, the call as
    written), imports as the local modules it imports. Why both in one walk: the caller of a helper module's calls is every part that imports it."""
    tree = ast.parse(source)
    consts = _module_constants(tree)
    aliases = {}
    # cloud -> {local name: what it imports from that cloud's library}
    clouds = {}
    imports = set()
    # Why two passes: an import may come after the function that uses it, as Python allows.
    for node in ast.walk(tree):
        if isinstance(node, ast.ImportFrom) and node.level == 0 and node.module in CLOUD_MODULES:
            clouds.setdefault(node.module.split(".")[1], {}).update((a.asname or a.name, a.name) for a in node.names)
        elif isinstance(node, ast.ImportFrom) and node.level == 0 and node.module == "katta":
            for a in node.names:
                if a.name in PUBLIC_CLIENTS:
                    aliases[a.asname or a.name] = a.name
        elif isinstance(node, ast.ImportFrom) and node.level == 0 and node.module:
            imports.update(m for m in (node.module, *(f"{node.module}.{a.name}" for a in node.names))
                           if m in local_modules)
        elif isinstance(node, ast.Import):
            imports.update(a.name for a in node.names if a.name in local_modules)
    calls = []
    for node in ast.walk(tree):
        if not isinstance(node, ast.Call):
            continue
        if isinstance(node.func, ast.Name) and node.func.id in aliases:
            client = aliases[node.func.id]
            arg = node.args[0] if node.args else next((k.value for k in node.keywords if k.arg == "name"), None)
            found = (client, None if arg is None else _text(arg, consts), client, None)
        else:
            found = None
            for cloud, names in clouds.items():
                sdk = (_gcp().call if cloud == "gcp" else _cloud_call)(node, names, consts)
                if sdk is not None:
                    found = (*sdk, cloud)
                    break
            if found is None:
                continue
        client, name, how, provider = found
        calls.append((client, name, node.lineno, node.col_offset, provider, how))
    if "gcp" in clouds:
        calls.extend((client, name, node.lineno, node.col_offset, "gcp", "resource name")
                     for client, name, node in _gcp().resource_names(tree, consts))
    # Why sorted: ast.walk is breadth-first, and findings must come in the file's own order.
    calls.sort(key=lambda c: (c[2], c[3]))
    return calls, imports


def _owners(world, kind, attr, name):
    """The parts of `kind` whose `attr` (tables, buckets, topics, ...) holds `name`. Why: kv, blob and topic name
    what a part holds, not the part, as boto3 does."""
    return [pname for pname, p in world.parts_of_kind(kind) if name in getattr(p, attr)]


def _one(found, what, name):
    """(part, None) for exactly one owner, else (None, why). Why the same words as the clients: the reader sees at
    build time what the first call would have answered."""
    if len(found) == 1:
        return found[0], None
    if found:
        return None, f"{what} {name!r} is declared in {len(found)} parts ({', '.join(found)}); rename one"
    return None, f"there is no {what} called {name!r} on the canvas"


def _by_part_name(world, kind, what):
    """A resolver for clients that name the part itself (sql, redis, cql). Why one maker: the three differ only in
    the kind they accept and the word in the message."""
    return lambda name: (name, None) if world.has_part(name, kind) else (None, f"there is no {what} called {name!r} "
                                                                            "on the canvas")


def _resolvers(world):
    """client -> name -> (part, None) or (None, why). Why each mirrors its client (clients/*.py): the part a call
    reaches at run time is the part whose arrow is needed; a lookup that differed would check the wrong arrow."""
    def docs(name):
        parts = world.parts_of_kind("document-database")
        if any(p == name for p, _ in parts):
            return name, None
        found = _owners(world, "document-database", "collections", name)
        if not found and len(parts) == 1:
            return parts[0][0], None
        return _one(found, "document collection", name)

    def search(name):
        if world.has_part(name, "search-engine"):
            return name, None
        return _one(_owners(world, "search-engine", "indexes", name), "search index", name)

    def queue(name):
        return _one([p.name for p, _ in find_queues(world.parts_of_kind("queue"), name)], "queue", name)

    def stream(name):
        parts = world.parts_of_kind("event-stream")
        owners = [p for p, part in parts if name in part.topics]
        if not owners:
            # Why: an undeclared topic goes to an auto-creating stream part, else the first (clients/stream.py route)
            owners = [p for p, part in parts if part.auto_create][:1] or [p for p, _ in parts[:1]]
        return _one(owners, "event stream topic", name)

    http_parts = frozenset(n for kind in HTTP_KINDS for n, _ in world.parts_of_kind(kind))
    zones = [(part.zone, n) for n, part in world.parts_of_kind("dns")]

    def http(name):
        if name in http_parts:
            return name, None
        low = name.lower().rstrip(".")
        for zone, dns in zones:
            # Why the zone's part: the client asks that DNS part first (clients/http.py resolve); what the record
            # answers is the zone's own arrow, which its file check already holds to the canvas.
            if low == zone or low.endswith("." + zone):
                return dns, None
        return None, f"no part or DNS zone on the canvas answers {name!r}"

    return {
        "sql": _by_part_name(world, "sql-database", "SQL database"),
        "redis": _by_part_name(world, "cache", "cache"),
        "cql": _by_part_name(world, "wide-column-database", "wide-column database"),
        "kv": lambda n: _one(_owners(world, "key-value-store", "tables", n), "key-value table", n),
        "blob": lambda n: _one(_owners(world, "object-storage", "buckets", n), "bucket", n),
        "topic": lambda n: _one(_owners(world, "pubsub", "topics", n), "topic", n),
        "docs": docs, "search": search, "queue": queue, "stream": stream, "http": http,
    }


class _Findings:
    """The ordered, de-duplicated list of findings. Why de-duplicated: one call inside a loop or a helper imported by
    two parts must be one line on the screen per missing arrow, not one per path to it."""

    def __init__(self, arrows):
        self.items = []
        self._seen = set()
        self.arrows = arrows

    # Why a column (0-based, as the sandbox's findings): a line may hold two calls, and the editor marks the right one
    def add(self, file, line, message, arrow=None, column=0):
        key = (file, line, message)
        if key not in self._seen:
            self._seen.add(key)
            item = {"file": file, "line": line or 1, "column": column, "rule": "wiring", "message": message}
            if arrow is not None:
                item["arrow"] = {"from": arrow[0], "to": arrow[1]}
            self.items.append(item)

    def need(self, src, dst, file, line, what, column=0):
        """Report `what` unless the canvas has the arrow src -> dst. Why directed: a call, a delivery or a message
        goes one way, and the arrow says which way the design lets it go."""
        if src != dst and (src, dst) not in self.arrows:
            self.add(file, line, f"{what} needs an arrow from {src} to {dst}; draw it on the canvas", (src, dst), column)


def _callers(specs, sources):
    """module -> the code parts whose file imports it, directly or through other local modules."""
    local = {module_name_for(p) for p in sources}
    graph = {}
    for path, text in sources.items():
        try:
            graph[module_name_for(path)] = scan_module(text, local)[1]
        except SyntaxError:   # Why skipped: stage 1 already refused the file, and stage 2 runs only when it passed
            graph[module_name_for(path)] = set()
    out = {}
    for spec in specs:
        if spec.get("kind") not in CODE_KINDS:
            continue
        file = spec.get("file") if str(spec.get("file") or "").endswith(".py") else f"{spec.get('name')}.py"
        todo, seen = [module_name_for(file)], set()
        while todo:
            m = todo.pop()
            if m in seen or m not in graph:
                continue
            seen.add(m)
            out.setdefault(m, []).append(spec["name"])
            todo.extend(graph[m])
    return out


def _check_calls(world, specs, sources, found):
    """Every client call in the code must name a part the calling part has an arrow to. Why per caller part: a
    helper module runs inside each part that imports it, so each needs its own arrow."""
    resolve = _resolvers(world)
    callers = _callers(specs, sources)
    local = {module_name_for(p) for p in sources}
    for path in sorted(sources):
        parts = callers.get(module_name_for(path))
        if not parts:
            continue
        calls, _ = scan_module(sources[path], local)
        for client, name, line, col, provider, how in calls:
            if name is None:
                # Why refused (Decided by Claude, owner to confirm): a name made while running cannot be checked
                # against the arrows, and 21 section 7.1 asks that every call follows one.
                what = "part" if provider is None else _tables(provider)[0][client]
                said = f'{how}(...) must name its {what} with text, like {how}("name")' if how != "resource name" else \
                    f"a resource name must end in the {what}'s name written as text"
                found.add(path, line, f"{said}, so its arrow can be checked", column=col)
                continue
            if provider is None:
                target, why = resolve[client](name)
            else:
                owners, mine = _cloud_owners(world, client, name, provider)
                if owners and not mine:
                    continue  # Why: check_providers has reported it as a build finding
                target, why = _one(mine, _tables(provider)[0][client], name)
            if target is None:
                found.add(path, line, f"{how}({name!r}): {why}", column=col)
                continue
            for caller in parts:
                found.need(caller, target, path, line, f"{how}({name!r}) in {caller}", col)
        _check_task_targets(world, path, sources[path], calls, found)


def _check_task_targets(world, path, source, calls, found):
    """A Cloud Tasks URL is sent by the queue, so it needs the arrow queue -> part. Why only a file that names one
    queue: with two, which queue a URL goes to is not known before running (the client checks it then)."""
    if "tasks_v2" not in source:
        return
    queues = set()
    for client, name, _, _, provider, _ in calls:
        if client == "queue" and provider == "gcp" and name is not None:
            queues.update(_cloud_owners(world, client, name, provider)[1])
    if len(queues) != 1:
        return
    queue = next(iter(queues))
    reachable = frozenset(n for kind in (*HTTP_KINDS, "function") for n, _ in world.parts_of_kind(kind))
    tree = ast.parse(source)
    for url, node in _gcp().task_urls(tree, _module_constants(tree)):
        target = _gcp().url_target(url, reachable.__contains__)
        if target is not None:
            found.need(queue, target[0], path, node.lineno, f"a task for {url} from {queue}", node.col_offset)


def _cloud_owners(world, client, name, provider):
    """(every part holding `name`, those a `provider` library may use): a part with no cloud told is anybody's."""
    # Why the queue's own rule: a queue is also found by its part's name
    if client == "queue":
        owners = [p.name for p, _ in find_queues(world.parts_of_kind("queue"), name)]
    else:
        owners = _tables(provider)[1][client](world, name)
    return owners, [p for p in owners if world.provider_of(p) in (None, provider)]


def check_providers(world, sources):
    """Build findings: a cloud library used on another cloud's part (plan section 13). Why stage 1 and not wiring: no
    arrow can fix it, only the code or the drawing."""
    local = {module_name_for(p) for p in sources}
    out = []
    for path in sorted(sources):
        try:
            calls, _ = scan_module(sources[path], local)
        except SyntaxError:   # Why: the static check has already refused the file
            continue
        for client, name, line, col, provider, how in calls:
            if provider is None or name is None:
                continue
            owners, mine = _cloud_owners(world, client, name, provider)
            if owners and not mine:
                nouns, _, generics = _tables(provider)
                generic = generics.get(client, client)
                if generic in ("cosmos", "container"):
                    generic = "docs" if world.has_part(owners[0], "document-database") else "blob"
                what = f"{nouns[client]} {name!r}"
                if generic is None:
                    cloud = CLOUD_NAMES[provider].split(" ", 1)[1]
                    message = f"{what} is in {owners[0]}, another cloud's part: draw {CLOUD_NAMES[provider]} part " \
                              f"for {cloud} libraries"
                else:
                    message = wrong_provider(provider, what, owners[0], world.provider_of(owners[0]), generic)
                out.append({"file": path, "line": line, "column": col, "rule": "provider",
                            "message": f"{how}({name!r}): {message}"})
    return out


def _check_consumers(world, specs, found):
    """A worker or function reads its source along an arrow from it; a queue-fed function's timeout is checked
    against the queue's visibility timeout (24 Decision 13, function.check_queue_timeout) on every queue -> function
    arrow."""
    arrows = found.arrows
    by_name = {s.get("name"): s for s in specs}
    for spec in specs:
        name, kind = spec.get("name"), spec.get("kind")
        if kind not in ("worker", "function"):
            continue
        part = world.part(name)
        app = getattr(part, "app", None)
        if app is not None and spec.get("source") is not None and not getattr(app, "reads_source", True):
            found.add(spec.get("file") or name, 1, f"{name} has a `source` on the canvas, but a Cloud Run function "
                                                   "reads no queue: give the queue a Cloud Tasks task with the "
                                                   "function's URL, or subscribe the function to a topic (`to:`)")
        if app is not None:
            # Why its own check: its decorators, not the canvas `source`, say what starts it; and the queue timeout
            # rule is Lambda's (the Functions host renews the lock of a long run)
            app.wiring(found)
            continue
        try:
            src = _source_of(spec)
        except PartConfigError:   # Why: the timeline has already reported a source of the wrong shape
            src = None
        sources = {}
        if src is not None and world.part(src[0]) is not None:
            found.need(src[0], name, spec.get("file") or name, 1, f"{name} reads from {src[0]}, so it")
            sources[src[0]] = src[1]
        if kind != "function" or part is None:
            continue
        for a, b in sorted(arrows):
            if b == name and world.has_part(a, "queue"):
                sources.setdefault(a, None)
        for qpart_name, inner in sorted(sources.items()):
            qpart = world.part(qpart_name)
            if qpart is None or qpart.kind != "queue":
                continue
            if inner is not None:
                states = [st for _, st in find_queues([(qpart_name, qpart)], inner)]
            else:
                dlqs = {st.s.dlq_name for st in qpart.queues.values()}
                states = [st for q, st in qpart.queues.items() if q not in dlqs]
            qspec = by_name.get(qpart_name, {})
            for st in states:
                try:
                    check_queue_timeout(part.timeout_seconds, st.s.visibility_ms // 1000, name, st.s.name)
                except PartConfigError as err:
                    found.add(qspec.get("file") or qpart_name,
                              config_line(qspec.get("lines"), "queues", st.s.name, "visibility_timeout_seconds"),
                              err.message)


def _check_references(world, specs, found):
    """Names one part's file gives another part: a scheduler's targets and dead letter, a queue's dead-letter queue
    in another queue part, a topic's subscriptions. Their existence and kind are the parts' own wiring errors (the
    timeline and Linked.link); here each needs its arrow, from the part that sends to the part that receives."""
    for spec in specs:
        name, file, lines = spec.get("name"), spec.get("file") or spec.get("name"), spec.get("lines")
        part = world.part(name)
        if part is None:
            continue
        if part.kind == "scheduler":
            for schedule, target, dead_letter in part.targets():
                for field, ref in (("target", target), ("dead_letter", dead_letter)):
                    holder = _reference_part(world, ref, field == "dead_letter")
                    if holder is not None:
                        found.need(name, holder, file, config_line(lines, "schedules", schedule, field),
                                   f"schedule {schedule!r}: {field} {ref!r}")
        elif part.kind == "queue":
            for qname, st in part.queues.items():
                if st.dlq is not None:
                    found.need(name, st.dlq[0].name, file, st.s.dlq_line,
                               f"queue {qname!r}: dead-letter queue {st.s.dlq_name!r}")
        elif part.kind == "pubsub":
            for topic in part.topics.values():
                for sub in topic.subs:
                    to = sub.queue[0].name if sub.queue is not None else sub.push_target
                    if to is not None:
                        found.need(name, to, file, sub.to_line, f"topic {topic.name!r}: subscription to {sub.to!r}")
                    if sub.dlq is not None:
                        found.need(name, sub.dlq[0].name, file, sub.dlq_line,
                                   f"topic {topic.name!r}: dead-letter queue {sub.dlq_name!r}")


def _reference_part(world, ref, queue_only):
    """The part a scheduler's target or dead letter reaches, in the timeline's order (_resolve_target): a part by
    name, then a queue, then a topic. None when it does not resolve (the timeline has reported that already)."""
    if ref is None:
        return None
    if not queue_only and world.part(ref) is not None and hasattr(world.part(ref), "run_scheduled"):
        return ref
    queues = find_queues(world.parts_of_kind("queue"), ref)
    if len(queues) == 1:
        return queues[0][0].name
    if queue_only:
        return None
    for pname, p in world.parts_of_kind("pubsub"):
        if ref in p.topics or (pname == ref and len(p.topics) == 1):
            return pname
    return None


def check_wiring(world, specs, sources, arrows):
    """Stage 2's own findings for a world whose files passed stage 1. `arrows` is the canvas's [{from, to}].
    Why calls, then consumers, then references: the reader's own code first, as the screen lists it."""
    found = _Findings({(a.get("from"), a.get("to")) for a in arrows if isinstance(a, dict)})
    _check_calls(world, specs, sources, found)
    _check_consumers(world, specs, found)
    _check_references(world, specs, found)
    return found.items
