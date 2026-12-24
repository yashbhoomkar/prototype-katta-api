"""What the realtime gateway does only for Azure's WebPubSubServiceClient (cloud/azure/webpubsub.py): users' groups,
sends and closes that leave some connections out, permissions and member lists. Why apart from realtime.py:
`realtime("name")` has none of them.
"""

from .managed import extends, refusal
from .realtime import RealtimePart


@extends(RealtimePart)
class RealtimeNative:
    """Added to RealtimePart; uses its connections, groups and delivery."""

    def _do_send_except(self, ctx, kind, target, message, excluded):
        """A send to all, or to a group, that skips some connections."""
        ids = self._connections if kind == "all" else self._groups.get(target, ())
        self._deliver(ctx, [i for i in ids if i not in excluded], message)

    def _do_close_many(self, ctx, kind, target, excluded):
        """Close every connection, or those of a group or a user, but the excluded ones."""
        if kind == "group":
            ids = list(self._groups.get(target, ()))
        else:
            ids = [i for i, user in self._connections.items() if kind == "all" or user == target]
        for one in ids:
            if one not in excluded:
                self.disconnect(one)

    def _do_exists(self, ctx, kind, name):
        """Whether a group has a member, or a user a connection."""
        if kind == "group":
            return bool(self._groups.get(name))
        return name in self._connections.values()

    def _do_user_group(self, ctx, user, group, join):
        """A user's connections, the open ones and those made later, join or leave a group (None: all of them)."""
        mine = [i for i, held in self._connections.items() if held == user]
        if join:
            self._user_groups.setdefault(user, {})[group] = True
            for one in mine:
                self._groups.setdefault(group, {})[one] = True
            return
        wanted = self._user_groups.get(user, {})
        for name in list(self._groups) if group is None else [group]:
            wanted.pop(name, None)
            for one in mine:
                self._groups.get(name, {}).pop(one, None)
        if group is None:
            wanted.clear()

    def _do_leave_all(self, ctx, connection_id):
        for members in self._groups.values():
            members.pop(connection_id, None)

    def _do_permission(self, ctx, action, connection_id, permission, target):
        """Grant, revoke or check what a connection may do (to one group, or any when the target is None)."""
        if connection_id not in self._connections:
            raise refusal("GoneException", f"there is no connection {connection_id}", "Permission", 410)
        held = self.__dict__.setdefault("_permissions", set())
        key = (connection_id, permission, target)
        if action == "grant":
            held.add(key)
        elif action == "revoke":
            held.discard(key)
        return key in held or (connection_id, permission, None) in held

    def _do_members(self, ctx, group, top):
        members = [(i, self._connections[i]) for i in self._groups.get(group, ())]
        return members if top is None else members[:top]
