"""boto3's `cognito-idp` client over the user pool parts. `UserPoolId` and `ClientId` name the part; with one user pool
on the canvas any id means that pool, because at work the ids are made by AWS and read from the settings.

Signing up and in, refreshing, checking, revoking and signing out are the calls `identity("name")` makes
(parts/identity.py); changing and deleting users are in parts/identity_native.py. Every user is confirmed at sign up:
there are no confirmation codes, MFA, password reset, groups or devices. Behaviour follows the Amazon Cognito user pools
API Reference (docs.aws.amazon.com/cognito-user-identity-pools/latest/APIReference/), read 2026-12-24.
"""

import re

from . import managed

_REGION = re.compile(r"^[a-z]{2}-[a-z]+-\d_")
_DECLARED = ("a user pool and its app clients are the identity part and its settings file (.yaml); the simulated pool "
             "creates and changes none while the design runs")
_NOT = ("not simulated: every user is confirmed at sign up, and the pool has no confirmation codes, MFA, password "
        "reset, groups, devices, hosted sign-in or other providers")
# Why: the admin flows are the same sign in, made by a server
_FLOWS = {"ADMIN_USER_PASSWORD_AUTH": "USER_PASSWORD_AUTH", "ADMIN_NO_SRP_AUTH": "USER_PASSWORD_AUTH",
          "REFRESH_TOKEN": "REFRESH_TOKEN_AUTH"}


def pool_name(value):
    """The part's name inside a UserPoolId written as `us-east-1_name`."""
    return _REGION.sub("", value)


def service(world):
    """The Cognito user pool service of one world."""

    def holders(parts, name):
        found = [(n, name) for n, _ in parts if n == name]
        return found or ([(parts[0][0], name)] if len(parts) == 1 else [])

    find, parts, call = managed.road(world, "identity", "user pool", "identity", holders)

    def pool(params, key, op):
        name = pool_name(params[key])
        found = find(name)
        if found is None:
            raise managed.error("ResourceNotFoundException", f"User pool {params[key]} does not exist.", op)
        return found[0]

    # Why by trying: a token names no pool, and only the pool that issued it can tell
    def with_token(op, token, args=()):
        first = None
        for part in parts():
            try:
                return call(part, op, (token, *args))
            except Exception as err:  # noqa: BLE001  (the next pool may know the token)
                if getattr(err, "response", {}).get("Error", {}).get("Message") != "Invalid Access Token":
                    raise
                first = err
        raise first

    def attributes(params, key="UserAttributes"):
        out = {}
        for one in params.get(key) or ():
            out[one["Name"]] = one.get("Value", "")
        return out

    def sign_up(client, params):
        if not params.get("Password"):
            raise managed.error("InvalidParameterException", "Password is required", "SignUp")
        return call(pool(params, "ClientId", "SignUp"), "sign_up",
                    (params["Username"], params["Password"], attributes(params)))

    def initiate(part, params):
        flow = params["AuthFlow"]
        return {**call(part, "initiate_auth", (_FLOWS.get(flow, flow), dict(params.get("AuthParameters") or {}))),
                "ChallengeParameters": {}}

    def initiate_auth(client, params):
        return initiate(pool(params, "ClientId", "InitiateAuth"), params)

    def admin_initiate_auth(client, params):
        return initiate(pool(params, "UserPoolId", "AdminInitiateAuth"), params)

    def get_tokens_from_refresh_token(client, params):
        part = pool(params, "ClientId", "GetTokensFromRefreshToken")
        return call(part, "initiate_auth", ("REFRESH_TOKEN_AUTH", {"REFRESH_TOKEN": params["RefreshToken"]}))

    def get_user(client, params):
        return with_token("get_user", params["AccessToken"])

    def revoke_token(client, params):
        return call(pool(params, "ClientId", "RevokeToken"), "revoke_token", (params["Token"],))

    def global_sign_out(client, params):
        return with_token("global_sign_out", params["AccessToken"])

    def change_password(client, params):
        return with_token("change_password", params["AccessToken"],
                          (params.get("PreviousPassword"), params["ProposedPassword"]))

    def delete_user(client, params):
        return with_token("delete_user", params["AccessToken"])

    def update_user_attributes(client, params):
        return {**with_token("update_attributes", params["AccessToken"], (attributes(params),)),
                "CodeDeliveryDetailsList": []}

    # The admin calls name the pool and the user
    def admin(op, wire, params, args=()):
        return call(pool(params, "UserPoolId", wire), op, (params["Username"], *args))

    def admin_get_user(client, params):
        return admin("admin_get_user", "AdminGetUser", params)

    def admin_update_user_attributes(client, params):
        return admin("admin_update_attributes", "AdminUpdateUserAttributes", params, (attributes(params),))

    def admin_delete_user(client, params):
        return admin("admin_delete_user", "AdminDeleteUser", params)

    def admin_set_user_password(client, params):
        if not params.get("Permanent"):
            raise managed.error("InvalidParameterException", "a temporary password needs the NEW_PASSWORD_REQUIRED "
                                "challenge, which is not simulated: send Permanent=True", "AdminSetUserPassword")
        return admin("admin_set_password", "AdminSetUserPassword", params, (params["Password"],))

    def admin_user_global_sign_out(client, params):
        return admin("admin_sign_out", "AdminUserGlobalSignOut", params)

    def admin_confirm_sign_up(client, params):
        return admin("admin_confirm", "AdminConfirmSignUp", params, ("AdminConfirmSignUp",))

    def confirm_sign_up(client, params):
        return call(pool(params, "ClientId", "ConfirmSignUp"), "admin_confirm", (params["Username"], "ConfirmSignUp"))

    def list_users(client, params):
        if params.get("Filter") or params.get("AttributesToGet"):
            raise managed.error("InvalidParameterException", "filters and attribute choices are not simulated",
                                "ListUsers")
        users = call(pool(params, "UserPoolId", "ListUsers"), "list_users")["users"]
        start, most = int(params.get("PaginationToken") or 0), params.get("Limit") or 60
        out = {"Users": users[start:start + most]}
        if start + most < len(users):
            out["PaginationToken"] = str(start + most)
        return out

    handlers = {name: fn for name, fn in locals().items() if name in (
        "sign_up", "initiate_auth", "admin_initiate_auth", "get_tokens_from_refresh_token", "get_user", "revoke_token",
        "global_sign_out", "change_password", "delete_user", "update_user_attributes", "admin_get_user",
        "admin_update_user_attributes", "admin_delete_user", "admin_set_user_password", "admin_user_global_sign_out",
        "admin_confirm_sign_up", "confirm_sign_up", "list_users")}
    return managed.service("cognito-idp", handlers, "in the identity part's file (.yaml)", why=_NOT,
                           special={"create_group": _DECLARED, "delete_group": _DECLARED, "update_group": _DECLARED})


def identity_pools(world):
    """`cognito-identity`: identity pools hand out AWS credentials, which nothing here checks."""
    return managed.service("cognito-identity", {}, "in the identity part's file (.yaml)",
                           why="identity pools and AWS credentials are not simulated: sign users in with cognito-idp")
