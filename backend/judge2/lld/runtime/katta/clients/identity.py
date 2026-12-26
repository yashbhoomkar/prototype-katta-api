"""`identity(name)`: the reader's client of a user pool, shaped like boto3's `cognito-idp` client. `ClientId` is
accepted and ignored: a design has one pool per part and no app registrations."""

from .managed import factory, plain, text


class IdentityClient:
    __slots__ = ("_call",)

    def __init__(self, call):
        self._call = call

    def sign_up(self, Username, Password, UserAttributes=(), ClientId=None):
        attributes = {}
        for a in plain(list(UserAttributes), "SignUp", "UserAttributes"):
            if not isinstance(a, dict):
                text(None, "SignUp", "each of UserAttributes, a dict with Name and Value,")
            attributes[text(a.get("Name"), "SignUp", "Name")] = text(a.get("Value"), "SignUp", "Value")
        return self._call("sign_up", text(Username, "SignUp", "Username"), text(Password, "SignUp", "Password"), attributes)

    def initiate_auth(self, AuthFlow, AuthParameters, ClientId=None):
        return self._call("initiate_auth", text(AuthFlow, "InitiateAuth", "AuthFlow"),
                          plain(AuthParameters, "InitiateAuth", "AuthParameters") or {})

    # Why beside get_user: checking a signed token is the app's own work and has no quota
    def verify_token(self, AccessToken):
        return self._call("verify_token", text(AccessToken, "VerifyToken", "AccessToken"))

    def get_user(self, AccessToken):
        return self._call("get_user", text(AccessToken, "GetUser", "AccessToken"))

    def revoke_token(self, Token, ClientId=None):
        return self._call("revoke_token", text(Token, "RevokeToken", "Token"))

    def global_sign_out(self, AccessToken):
        return self._call("global_sign_out", text(AccessToken, "GlobalSignOut", "AccessToken"))


def make_identity_client(world):
    return factory(world, "identity", "identity", IdentityClient)
