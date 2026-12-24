"""azure-messaging-webpubsubservice over the realtime gateway parts: sends, groups, users, connections and the access
token. A part holds one hub.

Sends to all, to a group, a user or a connection are the calls `realtime("name")` makes, so state, cost and time are
the same through both. Messages FROM a client to the design are not simulated (a client calls the design's HTTP
endpoints), so the access token's URL is never connected to; a test connects clients. Signatures follow
azure-messaging-webpubsubservice 1.3.1.
"""

from ...parts import realtime_native  # noqa: F401  (adds what only this client calls to the part)
from ...clients.managed import plain
from . import managed
from .common import ItemPaged, options
from .errors import HttpResponseError

_PERMISSIONS = ("joinLeaveGroup", "sendToGroup")
_NO_FILTER = "an OData filter on connections is not simulated: send to a group or a user instead"


def _bad(message):
    return managed.error(400, "BadRequest", message)


def _name(value, what):
    """Why checked here: the SDK refuses an empty path segment before sending."""
    if not isinstance(value, str) or not value:
        raise ValueError(f"No value for given argument: {what}")
    return value


def _message(message, content_type):
    """A message as the part takes it: text or JSON data. Why no bytes: the part's clients read text."""
    if isinstance(message, (bytes, bytearray)):
        if content_type != "text/plain":
            raise _bad("binary messages are not simulated: send text or JSON")
        return bytes(message).decode("utf-8")
    return plain(message, "SendToConnection", "message")


class WebPubSubGroupMember:
    """One connection of a group, as list_connections gives it."""

    def __init__(self, connection_id, user_id):
        self.connection_id, self.user_id = connection_id, user_id


def build(world):
    """{name: object} of the Web PubSub client for this world."""
    find, parts, call = managed.road(world, "realtime-gateway", "realtime gateway", "realtime", managed.named_or_only)
    rand = world.rand.stream("webpubsub:tokens")

    class WebPubSubServiceClient:
        """azure.messaging.webpubsubservice.WebPubSubServiceClient."""

        __slots__ = ("_address", "_hub")

        # Why any credential: none is checked here
        def __init__(self, endpoint, hub, credential=None, **kwargs):
            if not endpoint:
                raise ValueError("Parameter 'endpoint' must not be None.")
            if not hub:
                raise ValueError("Parameter 'hub' must not be None.")
            self._address, self._hub = str(endpoint).rstrip("/"), hub

        @classmethod
        def from_connection_string(cls, connection_string, hub, **kwargs):
            return cls(managed.connection_endpoint(connection_string), hub)

        def _call(self, op, *args):
            return call(managed.pick(find, "realtime gateway", self._address), op, args)

        def _send(self, op, kind, target, message, content_type, excluded=None, filter=None):
            if filter is not None:
                raise _bad(_NO_FILTER)
            message = _message(message, content_type)
            if excluded:
                self._call("send_except", kind, target, message, tuple(excluded))
            else:
                self._call(op, *(() if target is None else (target,)), message)

        @options("message_ttl_seconds")
        def send_to_all(self, message, *, excluded=None, filter=None, content_type=None, **kwargs):
            self._send("send_to_all", "all", None, message, content_type, excluded, filter)

        @options("message_ttl_seconds")
        def send_to_group(self, group, message, *, excluded=None, filter=None, content_type=None, **kwargs):
            self._send("send_to_group", "group", _name(group, "group"), message, content_type, excluded, filter)

        @options("message_ttl_seconds")
        def send_to_user(self, user_id, message, *, filter=None, content_type=None, **kwargs):
            self._send("send_to_user", "user", _name(user_id, "user_id"), message, content_type, filter=filter)

        @options("message_ttl_seconds")
        def send_to_connection(self, connection_id, message, *, content_type=None, **kwargs):
            self._send("send_to_connection", "connection", _name(connection_id, "connection_id"), message,
                       content_type)

        @options()
        def add_connection_to_group(self, group, connection_id, **kwargs):
            self._call("add_connection_to_group", _name(group, "group"), _name(connection_id, "connection_id"))

        @options()
        def remove_connection_from_group(self, group, connection_id, **kwargs):
            self._call("remove_connection_from_group", _name(group, "group"), _name(connection_id, "connection_id"))

        @options()
        def remove_connection_from_all_groups(self, connection_id, **kwargs):
            self._call("leave_all", _name(connection_id, "connection_id"))

        @options()
        def add_user_to_group(self, group, user_id, **kwargs):
            self._call("user_group", _name(user_id, "user_id"), _name(group, "group"), True)

        @options()
        def remove_user_from_group(self, group, user_id, **kwargs):
            self._call("user_group", _name(user_id, "user_id"), _name(group, "group"), False)

        @options()
        def remove_user_from_all_groups(self, user_id, **kwargs):
            self._call("user_group", _name(user_id, "user_id"), None, False)

        @options()
        def connection_exists(self, connection_id, **kwargs):
            return self._call("connection_exists", _name(connection_id, "connection_id"))

        @options()
        def group_exists(self, group, **kwargs):
            return self._call("exists", "group", _name(group, "group"))

        @options()
        def user_exists(self, user_id, **kwargs):
            return self._call("exists", "user", _name(user_id, "user_id"))

        @options("reason")
        def close_connection(self, connection_id, **kwargs):
            self._call("close_connection", _name(connection_id, "connection_id"))

        @options("reason")
        def close_all_connections(self, *, excluded=None, **kwargs):
            self._call("close_many", "all", None, tuple(excluded or ()))

        @options("reason")
        def close_group_connections(self, group, *, excluded=None, **kwargs):
            self._call("close_many", "group", _name(group, "group"), tuple(excluded or ()))

        @options("reason")
        def close_user_connections(self, user_id, *, excluded=None, **kwargs):
            self._call("close_many", "user", _name(user_id, "user_id"), tuple(excluded or ()))

        def _permission(self, action, permission, connection_id, target_name):
            name = getattr(permission, "value", permission)
            if name not in _PERMISSIONS:
                raise _bad(f"permission is one of {', '.join(_PERMISSIONS)}")
            return self._call("permission", action, _name(connection_id, "connection_id"), name, target_name)

        @options()
        def grant_permission(self, permission, connection_id, *, target_name=None, **kwargs):
            self._permission("grant", permission, connection_id, target_name)

        @options()
        def revoke_permission(self, permission, connection_id, *, target_name=None, **kwargs):
            self._permission("revoke", permission, connection_id, target_name)

        @options()
        def has_permission(self, permission, connection_id, *, target_name=None, **kwargs):
            return self._permission("check", permission, connection_id, target_name)

        @options()
        def list_connections(self, *, group, top=None, **kwargs):
            return ItemPaged(lambda token: ([WebPubSubGroupMember(*one) for one in
                                             self._call("members", _name(group, "group"), top)], None))

        @options()
        def get_client_access_token(self, *, user_id=None, roles=None, minutes_to_expire=60, groups=None,
                                    client_protocol="Default", jwt_headers=None, **kwargs):
            if groups:
                raise HttpResponseError("groups in a token are not simulated: set auto_join in the gateway's file "
                                        "(.yaml) or call add_user_to_group")
            token = f"katta-{rand.getrandbits(64):016x}"
            base = f"{self._address.replace('https://', 'wss://').replace('http://', 'ws://')}/client/hubs/{self._hub}"
            return {"baseUrl": base, "token": token, "url": f"{base}?access_token={token}"}

        def close(self):
            """Nothing is connected."""

        def __enter__(self):
            return self

        def __exit__(self, *exc):
            return False

    return {"WebPubSubServiceClient": WebPubSubServiceClient}


PLAIN = (WebPubSubGroupMember,)
