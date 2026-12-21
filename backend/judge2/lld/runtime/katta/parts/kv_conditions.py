"""boto3.dynamodb.conditions for the reader: `Key` and `Attr` and the conditions they build.

Why its own file: these are reader-visible classes (bound as `from katta import Key, Attr`), not part of the
simulator; they only build the tuples the expression evaluator (kv_expr.py) already understands.
"""

from .kv_values import serialize

# ---- boto3.dynamodb.conditions: Key and Attr ---------------------------------------------------------------------

class ConditionBase:
    """A built condition (boto3's `Key("a").eq(1) & Attr("b").exists()`); holds the same tuples the parser makes.

    Why the parser's own tuples: the part evaluates a built condition and a written expression with one evaluator.
    """

    __slots__ = ("node",)

    # Why only the node: a condition is an immutable value
    def __init__(self, node):
        self.node = node

    # Why `&`, `|` and `~`: boto3 combines conditions with these operators.
    def __and__(self, other):
        return ConditionBase(("and", self.node, _cond(other)))

    # Why: boto3's `|` for OR
    def __or__(self, other):
        return ConditionBase(("or", self.node, _cond(other)))

    # Why: boto3's `~` for NOT
    def __invert__(self):
        return ConditionBase(("not", self.node))


# Why: only conditions combine with & and |, as in boto3; anything else is a mistake to report
def _cond(other):
    if not isinstance(other, ConditionBase):
        raise TypeError("a condition can only be combined with another condition")
    return other.node


# Why: a built value is serialized like any other, so a float fails here too
def _const(value):
    return ("const", serialize(value))


class AttributeBase:
    """boto3's attribute in a built condition. Values are serialized when the condition is built.

    Why at build time (boto3 does it at request time): the result is the same TypeError for a float, one line earlier,
    and a built condition then holds only stored values.
    """

    __slots__ = ("_path",)

    # Why a "lit" segment: a name given to Key()/Attr() is literal, never a #placeholder.
    def __init__(self, name):
        if not isinstance(name, str) or not name:
            raise TypeError("the attribute name must be a non-empty str")
        self._path = ("path", (("lit", name),))

    # Why: boto3's names, so a condition copied from production code works unchanged
    def eq(self, value):
        return ConditionBase(("cmp", "=", self._path, _const(value)))

    # Why: boto3's `<`
    def lt(self, value):
        return ConditionBase(("cmp", "<", self._path, _const(value)))

    # Why: boto3's `<=`
    def lte(self, value):
        return ConditionBase(("cmp", "<=", self._path, _const(value)))

    # Why: boto3's `>`
    def gt(self, value):
        return ConditionBase(("cmp", ">", self._path, _const(value)))

    # Why: boto3's `>=`
    def gte(self, value):
        return ConditionBase(("cmp", ">=", self._path, _const(value)))

    # Why: boto3's begins_with, the prefix test on a string or binary sort key
    def begins_with(self, value):
        return ConditionBase(("fn", "begins_with", (self._path, _const(value))))

    # Why: boto3's BETWEEN, both ends included
    def between(self, low, high):
        return ConditionBase(("between", self._path, _const(low), _const(high)))


# Why two classes: boto3's Key offers only what a key condition allows; Attr adds the filter and condition tests.
class Key(AttributeBase):
    __slots__ = ()


# Why: boto3's Attr: Key's tests plus the ones a filter or condition needs
class Attr(AttributeBase):
    __slots__ = ()

    # Why each method: boto3's Attr names, so copied production conditions work unchanged.
    def ne(self, value):
        return ConditionBase(("cmp", "<>", self._path, _const(value)))

    # Why: boto3's IN
    def is_in(self, values):
        return ConditionBase(("in", self._path, tuple(_const(v) for v in values)))

    # Why: boto3's attribute_exists
    def exists(self):
        return ConditionBase(("fn", "attribute_exists", (self._path,)))

    # Why: boto3's attribute_not_exists, the create-if-absent test
    def not_exists(self):
        return ConditionBase(("fn", "attribute_not_exists", (self._path,)))

    # Why: boto3's contains: a substring, a set member or a list element
    def contains(self, value):
        return ConditionBase(("fn", "contains", (self._path, _const(value))))
