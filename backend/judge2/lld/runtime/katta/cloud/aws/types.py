"""boto3.dynamodb.types: TypeSerializer and TypeDeserializer, the typed form the DynamoDB client speaks.

Why here and not with the DynamoDB client: code imports them on their own, to build items for transactions.
"""

from ...parts.kv_conditions import Attr as _Attr, AttributeBase, ConditionBase, _const
from ...parts.kv_values import DYNAMODB_CONTEXT, Binary, dtype, serialize


class Size(AttributeBase):
    """What Attr("a").size() gives: compared like an attribute. Why the path node replaced: every comparison built on it
    then tests the size, which the store's evaluator already knows."""

    __slots__ = ()

    def __init__(self, path):
        self._path = ("size", path)


class Attr(_Attr):
    """boto3's Attr with size() and attribute_type(). Why a subclass: `from katta import Attr` stays as it was."""

    __slots__ = ()

    def size(self):
        return Size(self._path)

    def attribute_type(self, value):
        return ConditionBase(("fn", "attribute_type", (self._path, _const(value))))


def _typed(value):
    """A value as the store keeps it (kv_values.serialize) with its type letter."""
    kind = dtype(value)
    if kind == "N":
        return {"N": str(value)}
    if kind == "NULL":
        return {"NULL": True}
    if kind == "L":
        return {"L": [_typed(v) for v in value]}
    if kind == "M":
        return {"M": {k: _typed(v) for k, v in value.items()}}
    if kind in ("SS", "NS", "BS"):
        return {kind: [str(v) if kind == "NS" else v for v in value]}
    return {kind: value}


class TypeSerializer:
    """boto3's serializer. Why through kv_values.serialize: the same refusals (float, mixed sets) as the store's."""

    def serialize(self, value):
        return _typed(serialize(value))


class TypeDeserializer:
    """boto3's deserializer: numbers come back as Decimal, sets as sets."""

    def deserialize(self, value):
        if not isinstance(value, dict) or len(value) != 1:
            raise TypeError("Value must be a nonempty dictionary whose key is a valid dynamodb type.")
        (kind, data), = value.items()
        if kind in ("S", "BOOL"):
            return data
        if kind == "B":
            return Binary(data)
        if kind == "N":
            return DYNAMODB_CONTEXT.create_decimal(data)
        if kind == "NULL":
            return None
        if kind == "L":
            return [self.deserialize(v) for v in data]
        if kind == "M":
            return {k: self.deserialize(v) for k, v in data.items()}
        if kind == "SS":
            return set(data)
        if kind == "BS":
            return {Binary(v) for v in data}
        if kind == "NS":
            return {DYNAMODB_CONTEXT.create_decimal(v) for v in data}
        raise TypeError(f"Dynamodb type {kind} is not supported")
