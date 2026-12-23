"""`boto3.resource("dynamodb")`: Table, batch_writer and the collections, taking and giving plain Python values.

Why the resource has a client class of its own: as in boto3, `dynamodb.meta.client` also takes plain values and
`Key`/`Attr` conditions. Each request is turned into the client's typed form before it is checked, and the reply back.
"""

import re
from types import SimpleNamespace

from ...parts.kv_conditions import ConditionBase
from ...parts.kv_values import serialize
from . import engine
from .types import TypeDeserializer, _typed

# Why: the request members that may hold a built condition
_CONDITIONS = ("KeyConditionExpression", "ConditionExpression", "FilterExpression")
# Why: the comparisons a built condition writes as themselves
_FUNCTIONS = ("begins_with", "contains", "attribute_exists", "attribute_not_exists", "attribute_type")
_PIECE = re.compile(r"[^.\[\]]+|\[\d+\]")
_LOAD = TypeDeserializer().deserialize


class _Builder:
    """Writes built conditions as expression text with #n and :v placeholders, as boto3's builder does."""

    def __init__(self):
        self.names, self.values, self.ns, self.vs = {}, {}, 0, 0

    def operand(self, node):
        kind = node[0]
        if kind == "const":
            key = f":v{self.vs}"
            self.vs += 1
            self.values[key] = _typed(node[1])
            return key
        if kind == "size":
            return f"size({self.operand(node[1])})"
        out = ""
        # Why split: boto3 reads "a.b[0]" in Attr("a.b[0]") as a path into maps and lists
        for piece in _PIECE.findall(node[1][0][1]):
            if piece.startswith("["):
                out += piece
                continue
            key = f"#n{self.ns}"
            self.ns += 1
            self.names[key] = piece
            out += f".{key}" if out else key
        return out

    def write(self, node):
        kind = node[0]
        if kind in ("and", "or"):
            return f"({self.write(node[1])} {kind.upper()} {self.write(node[2])})"
        if kind == "not":
            return f"(NOT {self.write(node[1])})"
        if kind == "cmp":
            return f"{self.operand(node[2])} {node[1]} {self.operand(node[3])}"
        if kind == "between":
            return f"{self.operand(node[1])} BETWEEN {self.operand(node[2])} AND {self.operand(node[3])}"
        if kind == "in":
            return f"{self.operand(node[1])} IN ({', '.join(self.operand(v) for v in node[2])})"
        if kind == "fn" and node[1] in _FUNCTIONS:
            return f"{node[1]}({', '.join(self.operand(v) for v in node[2])})"
        raise TypeError(f"not a condition: {kind}")


def _attribute_value(table):
    """The number of the AttributeValue shape: the structure with the type letters as members."""
    return next(i for i, entry in enumerate(table)
                if isinstance(entry, list) and entry[0] in ("{", "u") and "BOOL" in entry[2] and "S" in entry[2])


def _outward(table, attribute, at, value, builder):
    """A request with plain values as the client takes it, walked by its shape so only AttributeValues change."""
    if at == attribute:
        return _typed(serialize(value))
    entry = table[at]
    kind = entry[0] if isinstance(entry, list) else entry
    if kind == "{" and isinstance(value, dict):
        members, out, built = entry[2], {}, []
        for key, item in value.items():
            if key in _CONDITIONS and isinstance(item, ConditionBase):
                built.append((key, item))
            else:
                out[key] = _outward(table, attribute, members[key], item, builder) if key in members else item
        for key, condition in built:
            out[key] = builder.write(condition.node)
        for name, made in (("ExpressionAttributeNames", builder.names), ("ExpressionAttributeValues", builder.values)):
            if built and made:
                out[name] = {**out.get(name, {}), **made}
        return out
    if kind == "l" and isinstance(value, (list, tuple)):
        return [_outward(table, attribute, entry[1], v, builder) for v in value]
    if kind == "m" and isinstance(value, dict):
        return {k: _outward(table, attribute, entry[1], v, builder) for k, v in value.items()}
    return value


def _plain(item):
    return {k: _LOAD(v) for k, v in item.items()}


def _inward(reply):
    """A reply's typed items as plain values."""
    for name in ("Item", "Attributes", "LastEvaluatedKey"):
        if name in reply:
            reply[name] = _plain(reply[name])
    if "Items" in reply:
        reply["Items"] = [_plain(i) for i in reply["Items"]]
    if "Responses" in reply:
        found = reply["Responses"]
        if isinstance(found, dict):                       # BatchGetItem: {table: [item]}
            reply["Responses"] = {t: [_plain(i) for i in items] for t, items in found.items()}
        else:                                             # transactions and statement batches
            for entry in found:
                if "Item" in entry:
                    entry["Item"] = _plain(entry["Item"])
    if reply.get("UnprocessedKeys"):
        reply["UnprocessedKeys"] = {t: {**w, "Keys": [_plain(k) for k in w["Keys"]]}
                                    for t, w in reply["UnprocessedKeys"].items()}
    return reply


def _method(base, table, attribute, at):
    def call(self, *args, **kwargs):
        if not args:
            kwargs = _outward(table, attribute, at, kwargs, _Builder())
        return _inward(base(self, *args, **kwargs))

    call.__name__ = call.__qualname__ = base.__name__
    call.__signature__ = base.__signature__
    return call


def build(client):
    """The service resource of one client."""
    spec = engine.model("dynamodb")
    table, attribute = spec["shapes"], _attribute_value(spec["shapes"])
    cls = type(client)
    wrapped = {name: _method(getattr(cls, name), table, attribute, at)
               for name, (_, at) in spec["ops"].items() if at is not None}
    client = type(cls.__name__, (cls,), wrapped)(client.meta)

    class Base(engine.Resource):
        _client, _service = client, "dynamodb"

    class Table(Base):
        _identifiers = ("name",)
        _attributes = {"attribute_definitions": "AttributeDefinitions", "billing_mode_summary": "BillingModeSummary",
                       "creation_date_time": "CreationDateTime", "global_secondary_indexes": "GlobalSecondaryIndexes",
                       "item_count": "ItemCount", "key_schema": "KeySchema", "latest_stream_arn": "LatestStreamArn",
                       "latest_stream_label": "LatestStreamLabel", "stream_specification": "StreamSpecification",
                       "table_arn": "TableArn", "table_size_bytes": "TableSizeBytes", "table_status": "TableStatus"}

        @property
        def table_name(self):
            return self.name

        def load(self):
            self.meta.data = client.describe_table(TableName=self.name)["Table"]

        def put_item(self, **kwargs):
            return client.put_item(TableName=self.name, **kwargs)

        def get_item(self, **kwargs):
            return client.get_item(TableName=self.name, **kwargs)

        def update_item(self, **kwargs):
            return client.update_item(TableName=self.name, **kwargs)

        def delete_item(self, **kwargs):
            return client.delete_item(TableName=self.name, **kwargs)

        def query(self, **kwargs):
            return client.query(TableName=self.name, **kwargs)

        def scan(self, **kwargs):
            return client.scan(TableName=self.name, **kwargs)

        def batch_writer(self, overwrite_by_pkeys=None):
            return BatchWriter(self.name, overwrite_by_pkeys)

        def delete(self):
            return client.delete_table(TableName=self.name)

        def update(self, **kwargs):
            return client.update_table(TableName=self.name, **kwargs)

        def wait_until_exists(self):
            client.get_waiter("table_exists").wait(TableName=self.name)

        def wait_until_not_exists(self):
            client.get_waiter("table_not_exists").wait(TableName=self.name)

    class BatchWriter:
        """boto3's batch_writer: keeps the writes and sends them 25 at a time, the rest when the block ends."""

        def __init__(self, name, keys):
            self._name, self._keys, self._buffer = name, keys, []

        def put_item(self, Item):
            self._add({"PutRequest": {"Item": Item}}, Item)

        def delete_item(self, Key):
            self._add({"DeleteRequest": {"Key": Key}}, Key)

        def _add(self, request, item):
            if self._keys:
                # Why: a later write of the same key replaces the one still waiting, as boto3 does
                this = [item.get(k) for k in self._keys]
                self._buffer = [r for r in self._buffer
                                if [next(iter(r.values())).get("Item", next(iter(r.values())).get("Key")).get(k)
                                    for k in self._keys] != this]
            self._buffer.append(request)
            if len(self._buffer) >= 25:
                self._flush()

        def _flush(self):
            send, self._buffer = self._buffer[:25], self._buffer[25:]
            reply = client.batch_write_item(RequestItems={self._name: send})
            self._buffer.extend(reply["UnprocessedItems"].get(self._name, ()))

        def __enter__(self):
            return self

        def __exit__(self, *exc):
            while self._buffer:
                self._flush()
            return False

    def tables(params, size):
        for page in client.get_paginator("list_tables").paginate(
                **({} if size is None else {"PaginationConfig": {"PageSize": size}})):
            yield [Table(n) for n in page["TableNames"]]

    class ServiceResource:
        """`boto3.resource("dynamodb")`."""

        meta = SimpleNamespace(client=client, service_name="dynamodb")

        def Table(self, name):
            return Table(name)

        def create_table(self, **kwargs):
            return client.create_table(**kwargs)

        def batch_get_item(self, **kwargs):
            return client.batch_get_item(**kwargs)

        def batch_write_item(self, **kwargs):
            return client.batch_write_item(**kwargs)

        @property
        def tables(self):
            return engine.Collection(tables)

        def get_available_subresources(self):
            return ["Table"]

    return ServiceResource()
