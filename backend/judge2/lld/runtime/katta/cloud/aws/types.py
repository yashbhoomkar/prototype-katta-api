"""boto3.dynamodb.types: TypeSerializer and TypeDeserializer, the typed form the DynamoDB client speaks.

Why here and not with the DynamoDB client: code imports them on their own, to build items for transactions.
"""

from ...parts.kv_values import DYNAMODB_CONTEXT, dtype, serialize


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
        if kind in ("S", "B", "BOOL"):
            return data
        if kind == "N":
            return DYNAMODB_CONTEXT.create_decimal(data)
        if kind == "NULL":
            return None
        if kind == "L":
            return [self.deserialize(v) for v in data]
        if kind == "M":
            return {k: self.deserialize(v) for k, v in data.items()}
        if kind in ("SS", "BS"):
            return set(data)
        if kind == "NS":
            return {DYNAMODB_CONTEXT.create_decimal(v) for v in data}
        raise TypeError(f"Dynamodb type {kind} is not supported")
