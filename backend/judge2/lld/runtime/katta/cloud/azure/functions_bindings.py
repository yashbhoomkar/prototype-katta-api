"""What a binding of a function stands for: which part holds the thing it names, what an input reads from it, what an
output writes to it, and the binding expressions (`{code}`, `{queueTrigger}`, `{rand-guid}`) in its settings.

Why the facade clients do the work: a binding is the host calling the service for the function, so each makes the same
part call the client library would, and the meter, faults and races see it. Rules from learn.microsoft.com (Azure
Functions bindings and expression patterns), read 2026-12-23.
"""

import base64
import json
import re

from ...parts import cosmos_sql
from ...parts.base import PartConfigError
from ...parts.queue import find_queues
from ...sandbox.errors import ReaderError
from .. import topic_of, wrong_provider
from . import functions_types as t

# Why the doubled braces: `{{` is a literal brace in a binding setting
_EXPR = re.compile(r"\{\{|\}\}|\{([^{}]*)\}")
# Why: the .NET date format letters the docs' paths use, as their strftime forms
_DATE_PARTS = (("yyyy", "%Y"), ("MM", "%m"), ("dd", "%d"), ("HH", "%H"), ("mm", "%M"), ("ss", "%S"))
_BRACKET = re.compile(r"\[(\w+)\]")
_PARAM = re.compile(r"@(\w+)")


class Target:
    """The part a binding or trigger reaches and the name of the queue, topic, table or container there."""

    __slots__ = ("part", "name")

    # Why: the arrow is checked against the part, the call names the thing
    def __init__(self, part, name):
        self.part, self.name = part, name


class Missing:
    """A name no part holds. Why not an error at once: it is a wiring finding, reported with the other ones."""

    __slots__ = ("reason",)

    # Why: the words of the finding
    def __init__(self, reason):
        self.reason = reason


# Why: a name made while running cannot be checked against the arrows
def literal(declared, key):
    value = declared.params.get(key)
    if not isinstance(value, str) or not value:
        raise PartConfigError(f"{declared.decorator}: {key} must be given as text", declared.line)
    if "%" in value:
        raise PartConfigError(f"{declared.decorator}: {key} {value!r} names an app setting, which there is none of "
                              "here; write the name itself", declared.line)
    if "{" in value:
        raise PartConfigError(f"{declared.decorator}: {key} must be a fixed name so its arrow can be checked, not "
                              f"{value!r}", declared.line)
    return value


class Bindings:
    """One world's bindings: the facade clients and the generic ones, and the parts of the canvas."""

    # Why everything is listed once here: a binding resolves at build and is used on every run
    def __init__(self, world, names):
        self.world = world
        self.names = names
        self.datetime = world.sandbox.facade_attr("datetime", "datetime")
        self.timedelta = world.sandbox.facade_attr("datetime", "timedelta")
        self.zero = self.datetime(1970, 1, 1, tzinfo=world.sandbox.facade_attr("datetime", "timezone").utc)

    # Why: every part keeps epoch milliseconds
    def when(self, ms):
        return None if ms is None else self.zero + self.timedelta(milliseconds=ms)

    # Why: expressions and triggers read the simulated clock
    def now(self):
        return self.when(self.world.clock.epoch_ms)

    # Why: the text form the host gives a timer's times
    def iso(self):
        return self.now().strftime("%Y-%m-%dT%H:%M:%S.%f+00:00")

    # ---- which part --------------------------------------------------------------------------------------------
    def pick(self, declared, what, holders, generic, azure_only=True):
        """One part of `holders` [(part, name)] or Missing. Why the other clouds' parts are a build error: an Azure
        function's binding speaks only to Azure services."""
        world = self.world
        mine = [h for h in holders if not azure_only or world.provider_of(h[0]) in (None, "azure")]
        if len(mine) > 1:
            return Missing(f"{what} is declared in two parts ({', '.join(p for p, _ in mine)}); rename one")
        if mine:
            return Target(*mine[0])
        if holders:
            raise PartConfigError(f"{declared.decorator}: " + wrong_provider(
                "azure", what, holders[0][0], world.provider_of(holders[0][0]), generic), declared.line)
        return Missing(f"there is no {what} on the canvas")

    def queue(self, declared, name, service):
        """A queue of Queue Storage or Service Bus. Why the other service is refused: its trigger or binding is a
        different extension, which does not reach this one."""
        parts = self.world.parts_of_kind("queue")
        found = self.pick(declared, f"queue {name!r}", [(p.name, s.s.name) for p, s in find_queues(parts, name)],
                          "queue")
        if isinstance(found, Target):
            other = self.world.component_of(found.part)
            wrong = {"azure.service-bus": "azure.queue-storage", "azure.queue-storage": "azure.service-bus"}
            if other == wrong[service]:
                use = "service_bus_queue_*" if other == "azure.service-bus" else "queue_*"
                raise PartConfigError(f"{declared.decorator}: queue {name!r} is in {found.part}, a part of the other "
                                      f"Azure queue service; use the {use} decorators", declared.line)
        return found

    def holder(self, declared, kind, attr, what, name, generic):
        """A part of `kind` whose `attr` (topics, buckets, tables, ...) holds `name`."""
        holders = [(n, name) for n, part in self.world.parts_of_kind(kind) if name in getattr(part, attr)]
        return self.pick(declared, f"{what} {name!r}", holders, generic)

    def kafka(self, declared, name):
        """A Kafka topic: any cloud's stream part, chosen as the generic client chooses it."""
        parts = self.world.parts_of_kind("event-stream")
        owners = [p for p, part in parts if name in part.topics]
        owners = owners or [p for p, part in parts if part.auto_create][:1] or [p for p, _ in parts[:1]]
        return self.pick(declared, f"Kafka topic {name!r}", [(p, name) for p in owners], "stream", azure_only=False)

    def cosmos(self, declared, name):
        """A container. Why only a declared one: the client finds it by name, and Cosmos DB never makes one on a
        write."""
        holders = [(n, name) for n, part in self.world.parts_of_kind("document-database") if name in part.collections]
        return self.pick(declared, f"container {name!r}", holders, "docs")

    def cosmos_input(self, declared):
        """The settings of a Cosmos DB input that no canvas could make right."""
        p = declared.params
        query = p.get("sql_query")
        if p.get("id") is not None:
            if query is not None:
                raise PartConfigError(f"{declared.decorator}: give id or sql_query, not both", declared.line)
            # Why refused: the host would read with no partition key and find nothing, without a word
            if p.get("partition_key") is None:
                raise PartConfigError(f"{declared.decorator}: id needs partition_key too: one item is read by its id "
                                      "and its partition key", declared.line)
        if query is None:
            return
        try:
            _, names = cosmos_sql.parse(_cosmos_query(query)[0])
        except cosmos_sql.QueryError as err:
            raise PartConfigError(f"{declared.decorator}: sql_query: {err}", declared.line) from None
        if any(not n.startswith("@binding") for n in names):
            raise PartConfigError(f"{declared.decorator}: sql_query takes values as binding expressions such as "
                                  "{id}; there is no setting for @ parameters", declared.line)

    def event_grid(self, declared):
        """The topic an Event Grid output publishes to. Why guessed from what there is: the decorator names an app
        setting, not the topic."""
        setting = declared.params.get("topic_endpoint_uri") or declared.params.get("connection") or ""
        topics = [(n, name) for n, part in self.world.parts_of_kind("pubsub") for name in part.topics]
        if "://" in setting:
            name = topic_of(setting, None)
        else:
            mine = [name for n, name in topics if self.world.provider_of(n) in (None, "azure")]
            if setting in mine:
                name = setting
            elif len(mine) == 1:
                name = mine[0]
            else:
                return Missing(f"cannot tell which Event Grid topic the setting {setting!r} means; give the topic's "
                               "endpoint URL, or name the setting like the topic")
        return self.pick(declared, f"Event Grid topic {name!r}", [h for h in topics if h[1] == name], "topic")

    def sql(self, declared, table):
        """The SQL part holding `table`, else the only SQL part."""
        parts = self.world.parts_of_kind("sql-database")
        holders = [(n, table) for n, part in parts if table and part.primary_key(table) is not None]
        if not holders and len(parts) == 1:
            holders = [(parts[0][0], table)]
        return self.pick(declared, f"SQL table {table!r}" if table else "SQL database", holders, "sql",
                         azure_only=False)

    def resolve(self, declared):
        """Target or Missing of an input or output binding; a PartConfigError for what no canvas could make right."""
        kind, p = declared.kind, declared.params
        if kind == "queue":
            return self.queue(declared, literal(declared, "queue_name"), "azure.queue-storage")
        if kind == "bus":
            if p.get("topic_name"):
                return self.holder(declared, "queue", "bus_topics", "topic", literal(declared, "topic_name"), "topic")
            return self.queue(declared, literal(declared, "queue_name"), "azure.service-bus")
        if kind == "eventhub":
            return self.holder(declared, "event-stream", "topics", "event hub", literal(declared, "event_hub_name"),
                               "stream")
        if kind == "kafka":
            if p.get("avro_schema"):
                raise PartConfigError(f"{declared.decorator}: Avro schemas are not available yet", declared.line)
            return self.kafka(declared, literal(declared, "topic"))
        if kind == "eventgrid":
            return self.event_grid(declared)
        if kind == "blob":
            path = p.get("path")
            container = path.split("/", 1)[0] if isinstance(path, str) else ""
            if "/" not in str(path) or not container or "{" in container or "%" in container:
                raise PartConfigError(f"{declared.decorator}: path must be \"container/blob name\" with the container "
                                      f"written out, not {path!r}", declared.line)
            return self.holder(declared, "object-storage", "buckets", "container", container, "blob")
        if kind == "table":
            return self.holder(declared, "key-value-store", "tables", "table", literal(declared, "table_name"), "kv")
        if kind == "cosmos":
            if declared.direction == "in":
                self.cosmos_input(declared)
            return self.cosmos(declared, literal(declared, "container_name"))
        if kind == "sql":
            return self.resolve_sql(declared)
        raise PartConfigError(f"{declared.decorator}: a binding of type {p.get('type', kind)!r} is not available yet: "
                              "there is no simulator for that service", declared.line)

    # Why: the table is read from the query, as the decorator names no part
    def resolve_sql(self, declared):
        text = declared.params.get("command_text")
        if not isinstance(text, str) or not text:
            raise PartConfigError(f"{declared.decorator}: command_text must be given as text", declared.line)
        if declared.direction == "out":
            # Why: an output names a table, and writes each row as an upsert by its key
            return self.sql(declared, _table_name(text))
        if str(declared.params.get("command_type") or "Text").lower() != "text":
            raise PartConfigError(f"{declared.decorator}: stored procedures are not available yet; give the query "
                                  "as command_type=\"Text\"", declared.line)
        found = re.search(r"\bfrom\s+((?:\[?\w+\]?\.)?\[?\w+\]?)", text, re.I)
        return self.sql(declared, _table_name(found.group(1)) if found else None)

    # ---- binding expressions -----------------------------------------------------------------------------------
    def expand(self, template, data):
        """A setting with its `{...}` expressions replaced from what triggered the run (`data`)."""
        if not isinstance(template, str) or "{" not in template and "}" not in template:
            return template

        # Why one pass: a value holding braces must not be expanded again
        # Why: one expression, from the built-in ones or from what triggered the run
        def value(match):
            if match.group(1) is None:
                return match.group(0)[0]
            return _text(self.value(match.group(1).strip(), data))

        return _EXPR.sub(value, template)

    def value(self, expression, data):
        low = expression.lower()
        if low in ("rand-guid", "sys.randguid"):
            return self.world.rand.uuid4()
        if low == "sys.utcnow" or low == "datetime" or low.startswith("datetime:"):
            form = expression.partition(":")[2] or "yyyy-MM-ddTHH-mm-ssZ"
            for letters, code in _DATE_PARTS:
                form = form.replace(letters, code)
            return self.now().strftime(form)
        found = data
        for step in low.split("."):
            if not isinstance(found, dict):
                break
            found = next((v for k, v in found.items() if str(k).lower() == step), None)
        else:
            if found is not None:
                return found
        raise LookupError(f"binding expression {{{expression}}} has no value: what triggered this run has no "
                          f"{expression!r}")

    # ---- inputs ------------------------------------------------------------------------------------------------
    def read(self, declared, target, data, annotation):
        """The value of one input binding."""
        return getattr(self, f"_read_{declared.kind}")(declared, target, data, annotation)

    # Why None for a missing blob: the host gives the function no stream
    def _read_blob(self, declared, target, data, annotation):
        container, _, name = self.expand(declared.params["path"], data).partition("/")
        client = self.names["BlobServiceClient"]().get_blob_client(container, name)
        try:
            content = client.download_blob().readall()
        except self.names["ResourceNotFoundError"]:
            return None
        if annotation is str:
            return content.decode("utf-8")
        if annotation is bytes:
            return content
        return t.InputStream(data=content, name=f"{container}/{name}", uri=client.url, length=len(content))

    def _read_table(self, declared, target, data, annotation):
        """JSON text: one entity for both keys, else a list, as the Python worker hands it over."""
        p = declared.params
        pk, rk = (self.expand(p.get(k), data) for k in ("partition_key", "row_key"))
        client = self.names["TableClient"].from_connection_string("binding", target.name)
        if pk is not None and rk is not None:
            try:
                return json.dumps(dict(client.get_entity(pk, rk)), default=_json_value)
            except self.names["ResourceNotFoundError"]:
                return None
        where = [] if p.get("filter") is None else [self.expand(p["filter"], data)]
        for field, key in (("PartitionKey", pk), ("RowKey", rk)):
            if key is not None:
                quoted = str(key).replace("'", "''")
                where.append(f"{field} eq '{quoted}'")
        take = None if p.get("take") is None else int(self.expand(str(p["take"]), data))
        if where:
            found = client.query_entities(" and ".join(f"({w})" for w in where), results_per_page=take)
        else:
            found = client.list_entities(results_per_page=take)
        # Why one page under `take`: the binding asks once
        rows = next(iter(found.by_page()), ()) if take is not None else found
        return json.dumps([dict(e) for e in rows], default=_json_value)

    # Why the library's own client: a binding then makes the calls, costs and errors the same code would with it
    def _container(self, target):
        client = self.names["CosmosClient"]("https://katta.documents.azure.com", None)
        return client.get_database_client("katta").get_container_client(target.name)

    def _read_cosmos(self, declared, target, data, annotation):
        """One item by id and partition key, else every page of the query (of the whole container without one)."""
        p = declared.params
        pk, item_id = (None if p.get(k) is None else self.expand(p[k], data) for k in ("partition_key", "id"))
        box = self._container(target)
        if item_id is not None:
            try:
                rows = [box.read_item(item_id, pk)]
            except self.names["CosmosResourceNotFoundError"]:
                rows = []
        else:
            text, used = _cosmos_query(p.get("sql_query") or "SELECT * FROM c")
            values = [{"name": name, "value": self.value(expression, data)} for name, expression in used]
            rows = box.query_items(text, parameters=values, partition_key=pk,
                                   enable_cross_partition_query=pk is None)
        return t.DocumentList(t.Document(row) for row in rows)

    # Why: the docs write T-SQL; brackets, dbo and @names are turned into what the SQL part takes
    def _read_sql(self, declared, target, data, annotation):
        p = declared.params
        params = {}
        for item in filter(None, (s.strip() for s in str(p.get("parameters") or "").split(","))):
            name, _, value = item.partition("=")
            params[name.strip().lstrip("@")] = self.expand(value.strip(), data)
        text = p["command_text"]
        # Why the names are kept: rows come back under the names the query wrote, whatever their case
        written = {n.lower(): n for n in _BRACKET.findall(text)}
        text = re.sub(r"\[?dbo\]?\.", "", text, flags=re.I)
        text = _BRACKET.sub(lambda m: f'"{m.group(1).lower()}"', text)
        if params:
            text = _PARAM.sub(lambda m: f"%({m.group(1)})s", text.replace("%", "%%"))
        cursor = self.names["sql"](target.part, row_factory="dict").execute(text, params or None)
        return t.SqlRowList(t.SqlRow({written.get(k, k): v for k, v in row.items()}) for row in cursor.fetchall())

    # ---- outputs -----------------------------------------------------------------------------------------------
    def write(self, declared, target, value, data):
        """Write one output's value, as the host does after the function returned."""
        getattr(self, f"_write_{declared.kind}")(declared, target, value, data)

    # Why base64: the host's default `messageEncoding` for Queue Storage, which its trigger reads back
    def _write_queue(self, declared, target, value, data):
        client = self.names["QueueClient"].from_connection_string("binding", target.name)
        for item in _many(value):
            client.send_message(base64.b64encode(_body(item, t.QueueMessage, declared)).decode("ascii"))

    # Why: one send call for all the messages of an output, as the host batches them
    def _write_bus(self, declared, target, value, data):
        client = self.names["ServiceBusClient"]("katta", None)
        sender = (client.get_topic_sender if declared.params.get("topic_name") else client.get_queue_sender)(target.name)
        message = self.names["ServiceBusMessage"]
        found = [message(_body(item, None, declared)) for item in _many(value)]
        if found:
            sender.send_messages(found if len(found) > 1 else found[0])

    # Why: one send call for one event or one batch
    def _write_eventhub(self, declared, target, value, data):
        client = self.names["EventHubProducerClient"]("katta", target.name, None)
        events = [self.names["EventData"](_body(item, None, declared)) for item in _many(value)]
        if len(events) == 1:
            client.send_event(events[0])
        elif events:
            client.send_batch(events)

    # Why: one produce per record, and a failure must fail the run
    def _write_kafka(self, declared, target, value, data):
        stream = self.names["stream"](target.name)
        for item in _many(value):
            stream.send(value=_body(item, None, declared)).get()

    # Why: the output takes objects or JSON and publishes them in one call
    def _write_eventgrid(self, declared, target, value, data):
        events = []
        for item in _many(value):
            if isinstance(item, (str, bytes)):
                events.extend(_many(json.loads(item)))
            elif isinstance(item, t.EventGridOutputEvent):
                when = item.event_time
                events.append({"id": item.id, "subject": item.subject, "eventType": item.event_type,
                               "data": item.get_json(), "dataVersion": item.data_version,
                               "eventTime": when.isoformat() if hasattr(when, "isoformat") else when})
            else:
                events.append(item)
        for event in events:
            if not isinstance(event, dict) or not ("eventType" in event or "type" in event):
                raise TypeError("an Event Grid output takes EventGridOutputEvent objects, or JSON of events with "
                                "their eventType")
        client = self.names["EventGridPublisherClient"](f"https://{target.name}.katta.eventgrid.azure.net/api/events",
                                                        None)
        client.send(events)

    # Why: an output binding overwrites, unlike the client's default
    def _write_blob(self, declared, target, value, data):
        container, _, name = self.expand(declared.params["path"], data).partition("/")
        content = value.read() if callable(getattr(value, "read", None)) else value
        if not isinstance(content, (str, bytes, bytearray)):
            raise TypeError(f"a blob output takes text, bytes or a stream, not {type(value).__name__}")
        self.names["BlobServiceClient"]().get_blob_client(container, name).upload_blob(content, overwrite=True)

    def _write_table(self, declared, target, value, data):
        """Insert only, as the Tables output binding does: an existing key fails the run."""
        if not isinstance(value, (str, bytes)):
            raise TypeError("a table output takes JSON text: out.set(json.dumps(entity))")
        client = self.names["TableClient"].from_connection_string("binding", target.name)
        for entity in _many(json.loads(value)):
            if not isinstance(entity, dict):
                raise TypeError("a table output takes one JSON object or a list of them")
            for field, key in (("PartitionKey", "partition_key"), ("RowKey", "row_key")):
                if field not in entity and declared.params.get(key) is not None:
                    entity[field] = self.expand(declared.params[key], data)
            client.create_entity(entity)

    def _write_cosmos(self, declared, target, value, data):
        """One upsert per document; one without an id gets a new one, as the binding does."""
        if isinstance(value, (str, bytes)):
            value = [t.Document(d) for d in _many(json.loads(value))]
        box = self._container(target)
        for doc in _many(value):
            if not isinstance(doc, t.Document):
                raise TypeError("a Cosmos DB output takes func.Document, func.DocumentList or JSON text")
            box.upsert_item({**doc, "id": doc.get("id") or self.world.rand.uuid4()})

    def _write_sql(self, declared, target, value, data):
        """One upsert by primary key per row, the SQL binding's way."""
        table, key = self.world.part(target.part).primary_key(target.name) or (target.name, [])
        db = self.names["sql"](target.part)
        for row in _many(value):
            if not isinstance(row, (t.SqlRow, dict)):
                raise TypeError("a SQL output takes func.SqlRow, func.SqlRowList or a list of rows")
            columns = [str(c).lower() for c in row.keys()]
            if not all(re.fullmatch(r"\w+", c) for c in columns):
                raise ValueError("a row's keys must be column names")
            quoted = ", ".join(f'"{c}"' for c in columns)
            text = f'INSERT INTO "{table}" ({quoted}) VALUES ({", ".join(["%s"] * len(columns))})'
            if key:
                keys = ", ".join(f'"{c}"' for c in key)
                rest = ", ".join(f'"{c}" = excluded."{c}"' for c in columns if c not in {k.lower() for k in key})
                text += f" ON CONFLICT ({keys}) DO " + (f"UPDATE SET {rest}" if rest else "NOTHING")
            db.execute(text, list(row.values()))

    # Why: a failed binding must name the decorator it came from, not a line of the runtime
    def guarded(self, declared, action, *args):
        try:
            return action(declared, *args)
        except ReaderError:
            raise
        except Exception as exc:  # noqa: BLE001  (any failure of the service or the value fails the run)
            raise ReaderError({"kind": type(exc).__name__, "message": f"{declared.decorator} "
                               f"({declared.arg}): {exc}", "file": declared.file, "line": declared.line}) from None


# Why: an output takes one value or a list of them
def _many(value):
    return list(value) if isinstance(value, (list, tuple, t.DocumentList)) else [value]


# Why one reading: every message output takes text or bytes (and the queue one its own message)
def _body(item, message_class, declared):
    if isinstance(item, str):
        return item.encode("utf-8")
    if isinstance(item, (bytes, bytearray)):
        return bytes(item)
    if message_class is not None and isinstance(item, message_class):
        return item.get_body()
    raise TypeError(f"{declared.decorator} takes text or bytes, not {type(item).__name__} (json.dumps a dict first)")


def _cosmos_query(query):
    """(query text, [(parameter name, binding expression)]). Why parameters: the host never splices a value into the
    text, it sends each `{expression}` as a query parameter, so a value cannot change the query."""
    used = []

    # Why `{{`: a literal brace, as in every other setting
    def name(match):
        if match.group(1) is None:
            return match.group(0)[0]
        used.append((f"@binding{len(used)}", match.group(1).strip()))
        return used[-1][0]

    return _EXPR.sub(name, query), used


# Why: `dbo.ToDo` and `[dbo].[ToDo]` both name the table todo
def _table_name(text):
    return text.replace("[", "").replace("]", "").strip().split(".")[-1].lower()


# Why: what an expression puts into a name or a key is text
def _text(value):
    return value if isinstance(value, str) else json.dumps(value) if isinstance(value, (dict, list, bool)) else str(value)


# Why: entities hold times and Edm values that JSON cannot write as they are
def _json_value(value):
    if hasattr(value, "isoformat"):
        return value.isoformat()
    return getattr(value, "value", str(value))
