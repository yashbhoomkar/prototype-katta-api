"""`realtime(name)`: the reader's client of a realtime gateway, with the method names of Azure Web PubSub's
WebPubSubServiceClient. A message is text or JSON data."""

from .managed import factory, plain, text


class RealtimeClient:
    __slots__ = ("_call",)

    def __init__(self, call):
        self._call = call

    def send_to_connection(self, connection_id, message):
        """A connection that is gone gets nothing and raises nothing, as in the real service."""
        self._call("send_to_connection", text(connection_id, "SendToConnection", "connection_id"),
                   plain(message, "SendToConnection", "message"))

    def send_to_group(self, group, message):
        self._call("send_to_group", text(group, "SendToGroup", "group"), plain(message, "SendToGroup", "message"))

    def send_to_user(self, user_id, message):
        self._call("send_to_user", text(user_id, "SendToUser", "user_id"), plain(message, "SendToUser", "message"))

    def send_to_all(self, message):
        self._call("send_to_all", plain(message, "SendToAll", "message"))

    def add_connection_to_group(self, group, connection_id):
        """A connection that is gone raises ClientError GoneException."""
        self._call("add_connection_to_group", text(group, "AddConnectionToGroup", "group"),
                   text(connection_id, "AddConnectionToGroup", "connection_id"))

    def remove_connection_from_group(self, group, connection_id):
        self._call("remove_connection_from_group", text(group, "RemoveConnectionFromGroup", "group"),
                   text(connection_id, "RemoveConnectionFromGroup", "connection_id"))

    def connection_exists(self, connection_id):
        return self._call("connection_exists", text(connection_id, "ConnectionExists", "connection_id"))

    def close_connection(self, connection_id):
        self._call("close_connection", text(connection_id, "CloseConnection", "connection_id"))


def make_realtime_client(world):
    return factory(world, "realtime-gateway", "realtime", RealtimeClient)
