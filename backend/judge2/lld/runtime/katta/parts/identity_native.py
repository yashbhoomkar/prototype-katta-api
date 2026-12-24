"""What the user pool does only for boto3's `cognito-idp` client (cloud/aws/cognito.py): changing and deleting users
and the admin calls. Why apart from identity.py: `identity("name")` has none of these.
"""

from .managed import extends
from .identity import IdentityPart


@extends(IdentityPart)
class IdentityNative:
    """Added to IdentityPart; uses its users and tokens."""

    def _user(self, username, op):
        found = self._users.get(username)
        if found is None:
            self._refuse("UserNotFoundException", "User does not exist.", op)
        return found

    def _password(self, password, op):
        if len(password) < self._password_min:
            self._refuse("InvalidPasswordException", "Password did not conform with policy: Password not long enough", op)

    def _attributes(self, username):
        return [{"Name": k, "Value": v} for k, v in self._users[username][1].items()]

    def _sign_out(self, username):
        self._access = {t: held for t, held in self._access.items() if held[0] != username}
        self._refresh = {t: held for t, held in self._refresh.items() if held[0] != username}

    def _do_change_password(self, token, old, new):
        username = self._holder(token, "ChangePassword")
        password, attributes = self._users[username]
        if password != old:
            self._refuse("NotAuthorizedException", "Incorrect username or password.", "ChangePassword")
        self._password(new, "ChangePassword")
        self._users[username] = (new, attributes)
        return {}

    def _do_delete_user(self, token):
        username = self._holder(token, "DeleteUser")
        del self._users[username]
        self._sign_out(username)
        return {}

    def _do_update_attributes(self, token, attributes):
        username = self._holder(token, "UpdateUserAttributes")
        self._users[username][1].update(attributes)
        return {}

    def _do_admin_get_user(self, username):
        self._user(username, "AdminGetUser")
        return {"Username": username, "UserAttributes": self._attributes(username), "Enabled": True,
                "UserStatus": "CONFIRMED"}

    def _do_admin_update_attributes(self, username, attributes):
        self._user(username, "AdminUpdateUserAttributes")[1].update(attributes)
        return {}

    def _do_admin_delete_user(self, username):
        self._user(username, "AdminDeleteUser")
        del self._users[username]
        self._sign_out(username)
        return {}

    def _do_admin_set_password(self, username, password):
        attributes = self._user(username, "AdminSetUserPassword")[1]
        self._password(password, "AdminSetUserPassword")
        self._users[username] = (password, attributes)
        return {}

    def _do_admin_sign_out(self, username):
        self._user(username, "AdminUserGlobalSignOut")
        self._sign_out(username)
        return {}

    def _do_admin_confirm(self, username, op):
        """Every user is confirmed at sign up, so a confirmation finds nothing to do, as the service answers it."""
        self._user(username, op)
        self._refuse("NotAuthorizedException", "User cannot be confirmed. Current status is CONFIRMED", op)

    def _do_list_users(self):
        return {"users": [{"Username": name, "Attributes": self._attributes(name), "Enabled": True,
                           "UserStatus": "CONFIRMED"} for name in sorted(self._users)]}
