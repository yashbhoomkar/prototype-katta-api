"""What the user pool does only for boto3's `cognito-idp` client (cloud/aws/cognito.py): changing and deleting users
and the admin calls. Why apart from identity.py: `identity("name")` has none of these.
"""

from .managed import extends
from .identity import IdentityPart

_SIGN_UP, _AUTH, _GET_USER = (IdentityPart._do_sign_up, IdentityPart._do_initiate_auth, IdentityPart._do_get_user)
# Why an object: a user made without a password can be signed in with no text at all
_NO_PASSWORD = object()


@extends(IdentityPart)
class IdentityNative:
    """Added to IdentityPart; uses its users and tokens."""

    def _unique(self, username, attributes, op):
        """Firebase keeps an email and a phone number to one user."""
        for field, words in (("email", "email"), ("phone_number", "phone number")):
            value = attributes.get(field)
            if value and any(a.get(field) == value for name, (_, a) in self._users.items() if name != username):
                self._refuse("AliasExistsException", f"the {words} is in use by another user", op)

    def _do_sign_up(self, username, password, attributes, firebase=False):
        """`sign_up`; with `firebase` the Admin SDK's create_user, which needs no password."""
        if not firebase:
            return _SIGN_UP(self, username, password, attributes)
        self._unique(username, attributes, "SignUp")
        if username in self._users:
            self._refuse("UsernameExistsException", "User already exists", "SignUp")
        # Why not the pool's own length check: Firebase's minimum is 6, which the Admin SDK's client has checked
        self._users[username] = (_NO_PASSWORD if password is None else password, attributes)
        return {"UserConfirmed": True, "UserSub": self._hex(32)}

    def _do_initiate_auth(self, flow, params):
        if flow == "USER_PASSWORD_AUTH":
            name = params.get("USERNAME")
        else:
            # Why the token's holder too: a disabled user must not get new access tokens with an old refresh token
            held = self._refresh.get(params.get("REFRESH_TOKEN"))
            name = held and held[0]
        user = self._users.get(name)
        if user is not None and user[1].get("disabled") == "true":
            self._refuse("NotAuthorizedException", "User is disabled.", "InitiateAuth")
        return _AUTH(self, flow, params)

    def _do_get_user(self, token, check_revoked=None):
        """`get_user`; with `check_revoked` given (Firebase's verify_id_token) the token's times come too."""
        reply = _GET_USER(self, token)
        if check_revoked is None:
            return reply
        username, expires, _ = self._access[token]
        # Why the cookie's own start first: a revocation is compared with when the token was made
        issued = self.__dict__.get("_cookies", {}).get(token, expires - self._access_token_seconds * 1000)
        if check_revoked:
            if self._users[username][1].get("disabled") == "true":
                self._refuse("NotAuthorizedException", "User is disabled.", "GetUser")
            if issued <= self.__dict__.get("_revoked", {}).get(username, -1):
                self._refuse("NotAuthorizedException", "Access Token has been revoked", "GetUser")
        epoch = self._clock.epoch_ms - self._clock.now_ms
        return {**reply, "Issued": (epoch + issued) // 1000, "Expires": (epoch + expires) // 1000}

    def _do_admin_session_cookie(self, token, seconds):
        """Firebase's session cookie: a signed token of its own, made for the holder of an ID token."""
        username = self._holder(token, "CreateSessionCookie")
        cookie = "sc-" + self._hex(48)
        expires = self._clock.now_ms + seconds * 1000
        # Why in both: the local check reads _issued, check_revoked reads _access
        self._access[cookie] = (username, expires, None)
        self._issued[cookie] = (username, expires)
        self.__dict__.setdefault("_cookies", {})[cookie] = self._clock.now_ms
        return {"SessionCookie": cookie}

    def _do_admin_revoke(self, username):
        """Refresh tokens stop; access tokens already made stay good until they expire or are checked."""
        self._user(username, "AdminUserGlobalSignOut")
        self._refresh = {t: held for t, held in self._refresh.items() if held[0] != username}
        self.__dict__.setdefault("_revoked", {})[username] = self._clock.now_ms
        return {}

    def _do_admin_delete_users(self, usernames):
        for username in usernames:
            if self._users.pop(username, None) is not None:
                self._sign_out(username)
        return {}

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

    def _do_admin_get_user(self, username, by=None):
        if by is not None:
            username = next((name for name, (_, a) in sorted(self._users.items()) if a.get(by) == username), None)
        self._user(username, "AdminGetUser")
        return {"Username": username, "UserAttributes": self._attributes(username), "Enabled": True,
                "UserStatus": "CONFIRMED"}

    def _do_admin_update_attributes(self, username, attributes, password=None, firebase=False):
        """With `firebase` an email or phone number must stay one user's and the reply is the user; boto3 (which a
        Cognito pool does not hold to that) passes neither."""
        held = self._user(username, "AdminUpdateUserAttributes")[1]
        if firebase:
            self._unique(username, attributes, "AdminUpdateUserAttributes")
        if password is not None:
            if not firebase:
                self._password(password, "AdminUpdateUserAttributes")
            self._users[username] = (password, held)
        held.update(attributes)
        return {"Username": username, "UserAttributes": self._attributes(username)} if firebase else {}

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
