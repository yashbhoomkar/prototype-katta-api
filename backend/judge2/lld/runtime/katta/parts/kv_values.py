"""DynamoDB values for the key-value simulator: boto3's serializer rules, DynamoDB's type letters, equality, sizes.

Why its own file: the client converts the reader's values exactly where boto3 does (before sending, raising TypeError
for a float in the reader's own line), and the part compares and sizes the same stored values; both need one set of
rules, and the expression modules (kv_expr.py, kv_update.py) build on them.
"""

from decimal import Clamped, Context, Decimal, Inexact, Overflow, Rounded, Underflow

from ..errors import ClientError

# Why boto3's own context: boto3 converts every number through a Decimal context of 38 digits that traps rounding,
# so 0.1 + an int beyond 38 digits fails in the reader's call exactly as it does at work.
DYNAMODB_CONTEXT = Context(Emin=-128, Emax=126, prec=38, traps=[Clamped, Overflow, Inexact, Rounded, Underflow])

# Why 400 KB: DynamoDB's item size limit [S31]; a too-large item is a real, easy error to provoke in a test.
MAX_ITEM_BYTES = 400 * 1024

# Why a sentinel (not None): None is DynamoDB's NULL value, which exists; a missing attribute is something else.
MISSING = object()


def validation(message, op):
    """The ClientError DynamoDB answers a malformed request with (HTTP 400, code ValidationException)."""
    return ClientError({"Error": {"Code": "ValidationException", "Message": message},
                        "ResponseMetadata": {"HTTPStatusCode": 400}}, op)


class Binary:
    """boto3.dynamodb.types.Binary: how the resource hands out and takes bytes.

    Why here and not with katta.aws's types: serialize() must take one, and it must not load a cloud library.
    """

    # Why the same refusal as boto3: text is not binary
    def __init__(self, value):
        if not isinstance(value, (bytes, bytearray)):
            raise TypeError("Value must be of the following types: <class 'bytearray'>, <class 'bytes'>")
        self.value = value

    # Why equal to bytes too: boto3 code compares an attribute with a b"..." literal
    def __eq__(self, other):
        return self.value == (other.value if isinstance(other, Binary) else other)

    # Why the bytes' hash: a BS set must answer `b"x" in item["tags"]`
    def __hash__(self):
        return hash(bytes(self.value))

    # Why: bytes(attribute) is how boto3 code unwraps it
    def __bytes__(self):
        return bytes(self.value)

    def __repr__(self):
        return f"Binary({self.value!r})"


# ---- values: boto3's TypeSerializer rules ------------------------------------------------------------------------

def _number(value):
    """A number as boto3 stores it: a Decimal through DYNAMODB_CONTEXT, refusing NaN and Infinity."""
    number = DYNAMODB_CONTEXT.create_decimal(value)
    if not number.is_finite():
        raise TypeError("Infinity and NaN not supported")
    return trimmed(number)


# Why a context of its own: dropping zeros counts as rounding, which boto3's context traps
_TRIM = Context(Emin=-128, Emax=126, prec=38)


def trimmed(number):
    """DynamoDB keeps a number without trailing zeros: 1.50 comes back as 1.5, and 100 stays 100 (not 1E+2)."""
    if not number.as_tuple().exponent:
        return number
    number = _TRIM.normalize(number)
    return number.quantize(Decimal(1), context=_TRIM) if number.as_tuple().exponent > 0 and number.adjusted() < 38 else number


def serialize(value):
    """The reader's Python value as the store keeps it, raising what boto3's serializer raises.

    Why on the client side: boto3 converts before sending, so `put_item(Item={"x": 1.5})` fails with TypeError in the
    reader's own line, and nothing reaches the table. Every container is new, so the reader keeps no reference into
    the store.
    """
    t = type(value)
    if value is None or t is bool or t is str:
        return value
    if t is int:
        return _number(value)
    if t is Decimal:
        return _number(value)
    if t is float:
        raise TypeError("Float types are not supported. Use Decimal types instead.")
    if t is bytes or t is bytearray:
        return bytes(value)
    if t is Binary:
        return bytes(value.value)
    if t is set or t is frozenset:
        items = [serialize(v) for v in value]
        kinds = {dtype(v) for v in items}
        if len(kinds) > 1 or (kinds and kinds.pop() not in ("N", "S", "B")):
            raise TypeError(f'Unsupported type "{t}" for value "{value}"')
        return set(items)
    if t is list or t is tuple:
        return [serialize(v) for v in value]
    if isinstance(value, dict):
        out = {}
        for k, v in value.items():
            if type(k) is not str:
                raise TypeError(f"map keys must be str, got {type(k).__name__}")
            out[k] = serialize(v)
        return out
    raise TypeError(f'Unsupported type "{t}" for value "{value}"')


def dtype(v):
    """DynamoDB's type letter of a stored value (S, N, B, BOOL, NULL, L, M, SS, NS, BS)."""
    t = type(v)
    if t is str:
        return "S"
    if t is Decimal:
        return "N"
    if t is bytes:
        return "B"
    if t is bool:
        return "BOOL"
    if v is None:
        return "NULL"
    if t is list:
        return "L"
    if t is dict:
        return "M"
    if t is set:
        return ("NS", "SS", "BS")[("N", "S", "B").index(dtype(next(iter(v))))] if v else "NS"
    raise TypeError(f"not a stored value: {t.__name__}")


def same(a, b):
    """DynamoDB equality: the same type AND the same value (Python's `Decimal(1) == True` must not count)."""
    ta = dtype(a)
    if ta != dtype(b):
        return False
    if ta == "L":
        return len(a) == len(b) and all(same(x, y) for x, y in zip(a, b))
    if ta == "M":
        return a.keys() == b.keys() and all(same(a[k], b[k]) for k in a)
    return a == b


def copy_out(v):
    """A copy of a stored value for the reader: containers are new, scalars are immutable and shared."""
    t = type(v)
    if t is dict:
        return {k: copy_out(x) for k, x in v.items()}
    if t is list:
        return [copy_out(x) for x in v]
    if t is set:
        return set(v)
    return v


def value_size(v):
    """Approximate stored bytes of a value, following DynamoDB's item-size rules (names plus values).

    Why approximate: DynamoDB's own number encoding is about one byte per two digits plus one; the rules are kept close
    enough that a test can provoke the 400 KB limit with the size it expects.
    """
    t = type(v)
    if t is str:
        return len(v) if v.isascii() else len(v.encode("utf-8"))
    if t is bytes:
        return len(v)
    if t is Decimal:
        return (len(v.as_tuple().digits) + 1) // 2 + 1
    if t is bool or v is None:
        return 1
    if t is list:
        return 3 + sum(1 + value_size(x) for x in v)
    if t is dict:
        return 3 + sum(1 + value_size(k) + value_size(x) for k, x in v.items())
    if t is set:
        return sum(value_size(x) for x in v)
    return 0


# Why the part refuses it, not the client: boto3 serializes an empty Python set (as NS) and sends it; DynamoDB answers
#   ValidationException because a set may not be empty, at any depth of the item. Wording as AWS sends it.
# Why frozenset too: the serializer accepts both, so an empty frozenset that reaches the part is the same empty set.
# Why `key`: in ExpressionAttributeValues AWS prefixes the message and names the placeholder (":e"); an item's
#   attribute keeps the plain wording. "An number set" (with two spaces before "may") is AWS's own text, and an empty
#   set is always NS because boto3 types it by its (absent) elements.
def check_no_empty_sets(value, op, key=None):
    """Raise ValidationException when `value` (an item or any value inside it) holds an empty set."""
    t = type(value)
    if t is set or t is frozenset:
        if not value:
            msg = "One or more parameter values were invalid: An number set  may not be empty"
            if key is not None:
                msg = f"ExpressionAttributeValues contains invalid value: {msg} for key {key}"
            raise validation(msg, op)
    elif t is dict:
        for v in value.values():
            check_no_empty_sets(v, op, key)
    elif t is list:
        for v in value:
            check_no_empty_sets(v, op, key)


def units(size, unit):
    """Capacity units of `size` bytes: a 4 KB read or a 1 KB write is one, rounded up (capacity unit sizes)."""
    return max(1, -(-size // unit))


def capacity(wanted, sizes, unit, factor=1.0, index=None):
    """[ConsumedCapacity] of one request. `sizes` {table: [bytes of each item]}; an eventual read is factor 0.5."""
    out = []
    for name, each in sizes.items():
        total = sum(units(size, unit) * factor for size in each)
        entry = {"TableName": name, "CapacityUnits": float(total)}
        if wanted == "INDEXES":
            entry["Table"] = {"CapacityUnits": 0.0 if index else float(total)}
            if index:
                entry["GlobalSecondaryIndexes"] = {index: {"CapacityUnits": float(total)}}
        out.append(entry)
    return out


def item_size(item):
    """Bytes of a whole item: every attribute name plus its value."""
    return sum(value_size(k) + value_size(v) for k, v in item.items())


