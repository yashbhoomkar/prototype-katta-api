"""`from katta.gcp import firebase_admin, messaging` and `from katta.gcp.firebase_admin import auth`: firebase-admin 7.8.

Messaging sends over the notification parts: a push to a token is what `notify("name").send_push` does, a list of
messages what `send_batch` does (50 to a request). A topic message is kept under "/topics/<name>": who is subscribed is
not simulated. A token the service cannot reach is UnregisteredError.

Auth is over the identity parts (Firebase Authentication and Identity Platform share this library). A user's uid is the
pool's username. The ID token a handler verifies is the AccessToken the pool gave at sign in. Verifying it is a local
check with no request (`identity("name").verify_token`); with `check_revoked` it asks the pool. As at Google, revoking refresh tokens does not stop an ID token until it
expires unless `check_revoked=True`. Signatures follow the installed SDK.
"""

import datetime
import inspect
import json

from ...errors import ClientError, EndpointConnectionError, ReadTimeoutError
from ...parts import identity_native  # noqa: F401  (adds what only the cloud libraries call to the pool)
from .. import common as shared
from . import common, managed

_PUSH = "a sender is the notification part; its limits are in the part's file (.yaml)"
_USERS = "a user pool is the identity part; its settings are in the part's file (.yaml)"
# Why: the documented most of one send_each
_EACH = 500
# Why these names: what Firebase calls a user's field, and the pool's attribute that holds it
_FIELDS = {"email": "email", "display_name": "name", "phone_number": "phone_number", "photo_url": "picture",
           "email_verified": "email_verified", "disabled": "disabled"}


# ---- errors: firebase_admin.exceptions ------------------------------------------------------------------------------
class FirebaseError(Exception):
    """The base of every firebase-admin error."""

    def __init__(self, code, message, cause=None, http_response=None):
        super().__init__(message)
        self.code, self.cause, self.http_response = code, cause, http_response


def _kind(name, base, code):
    """One error class. Why a maker: they differ only in base and code."""
    def __init__(self, message, cause=None, http_response=None):
        FirebaseError.__init__(self, code, message, cause, http_response)

    return type(name, (base,), {"__init__": __init__})


InvalidArgumentError = _kind("InvalidArgumentError", FirebaseError, "INVALID_ARGUMENT")
FailedPreconditionError = _kind("FailedPreconditionError", FirebaseError, "FAILED_PRECONDITION")
NotFoundError = _kind("NotFoundError", FirebaseError, "NOT_FOUND")
AlreadyExistsError = _kind("AlreadyExistsError", FirebaseError, "ALREADY_EXISTS")
ResourceExhaustedError = _kind("ResourceExhaustedError", FirebaseError, "RESOURCE_EXHAUSTED")
UnavailableError = _kind("UnavailableError", FirebaseError, "UNAVAILABLE")
DeadlineExceededError = _kind("DeadlineExceededError", FirebaseError, "DEADLINE_EXCEEDED")
EXCEPTIONS = (InvalidArgumentError, FailedPreconditionError, NotFoundError, AlreadyExistsError, ResourceExhaustedError,
              UnavailableError, DeadlineExceededError)
UnregisteredError = _kind("UnregisteredError", NotFoundError, "NOT_FOUND")
QuotaExceededError = _kind("QuotaExceededError", ResourceExhaustedError, "RESOURCE_EXHAUSTED")
SenderIdMismatchError = _kind("SenderIdMismatchError", FirebaseError, "PERMISSION_DENIED")
ThirdPartyAuthError = _kind("ThirdPartyAuthError", FirebaseError, "UNAUTHENTICATED")
UserNotFoundError = _kind("UserNotFoundError", NotFoundError, "NOT_FOUND")
UidAlreadyExistsError = _kind("UidAlreadyExistsError", AlreadyExistsError, "ALREADY_EXISTS")
EmailAlreadyExistsError = _kind("EmailAlreadyExistsError", AlreadyExistsError, "ALREADY_EXISTS")
PhoneNumberAlreadyExistsError = _kind("PhoneNumberAlreadyExistsError", AlreadyExistsError, "ALREADY_EXISTS")
InvalidIdTokenError = _kind("InvalidIdTokenError", InvalidArgumentError, "INVALID_ARGUMENT")
ExpiredIdTokenError = _kind("ExpiredIdTokenError", InvalidIdTokenError, "INVALID_ARGUMENT")
RevokedIdTokenError = _kind("RevokedIdTokenError", InvalidIdTokenError, "INVALID_ARGUMENT")
UserDisabledError = _kind("UserDisabledError", InvalidArgumentError, "INVALID_ARGUMENT")
# Why their own classes: code that keeps users signed in by cookie catches these, not the ID token's
InvalidSessionCookieError = _kind("InvalidSessionCookieError", InvalidArgumentError, "INVALID_ARGUMENT")
ExpiredSessionCookieError = _kind("ExpiredSessionCookieError", InvalidSessionCookieError, "INVALID_ARGUMENT")
RevokedSessionCookieError = _kind("RevokedSessionCookieError", InvalidSessionCookieError, "INVALID_ARGUMENT")
AUTH_ERRORS = (UserNotFoundError, UidAlreadyExistsError, EmailAlreadyExistsError, PhoneNumberAlreadyExistsError,
               InvalidIdTokenError, ExpiredIdTokenError, RevokedIdTokenError, UserDisabledError,
               InvalidSessionCookieError, ExpiredSessionCookieError, RevokedSessionCookieError)


def _down(err):
    """A part that did not answer, as this SDK says it."""
    cls = DeadlineExceededError if isinstance(err, ReadTimeoutError) else UnavailableError
    return cls(f"Failed to establish a connection: {err}", err)


# ---- messages -------------------------------------------------------------------------------------------------------
class _Model:
    """A message class of the SDK: keywords as fields, unset ones None."""

    _fields = ""

    def __init__(self, *args, **kwargs):
        names = self._fields.split()
        given = dict(zip(names, args), **kwargs)
        for name in given:
            if name not in names:
                raise TypeError(f"{type(self).__name__}() got an unexpected keyword argument {name!r}")
        self.__dict__.update({name: given.get(name) for name in names})


def _model(name, fields):
    return type(name, (_Model,), {"_fields": fields})


Notification = _model("Notification", "title body image")
Message = _model("Message", "data notification android webpush apns fcm_options token topic condition fid")
MulticastMessage = _model("MulticastMessage", "tokens data notification android webpush apns fcm_options fids")
# Why accepted and unread: per platform presentation changes nothing the judge can see
PLATFORM = tuple(_model(n, f) for n, f in (
    ("AndroidConfig", "collapse_key priority ttl restricted_package_name data notification fcm_options direct_boot_ok"),
    ("AndroidNotification", "title body icon color sound tag click_action channel_id image priority"),
    ("APNSConfig", "headers payload fcm_options live_activity_token"), ("APNSPayload", "aps kwargs"),
    ("Aps", "alert badge sound content_available category thread_id mutable_content custom_data"),
    ("ApsAlert", "title subtitle body loc_key loc_args"), ("WebpushConfig", "headers data notification fcm_options"),
    ("WebpushNotification", "title body icon actions badge data"), ("FCMOptions", "analytics_label")))


class SendResponse:
    """One message's outcome in a batch."""

    def __init__(self, resp, exception):
        self.message_id, self.exception = (resp or {}).get("name"), exception

    @property
    def success(self):
        return self.message_id is not None and self.exception is None


class BatchResponse:
    """What send_each returns."""

    def __init__(self, responses):
        self.responses = responses
        self.success_count = sum(1 for r in responses if r.success)
        self.failure_count = len(responses) - self.success_count


# ---- users -------------------------------------------------------------------------------------------------------------
class UserRecord:
    """auth.UserRecord."""

    def __init__(self, username, attributes):
        self.uid = username
        self.email, self.display_name = attributes.get("email"), attributes.get("name")
        self.phone_number, self.photo_url = attributes.get("phone_number"), attributes.get("picture")
        self.email_verified = attributes.get("email_verified") == "true"
        self.disabled = attributes.get("disabled") == "true"
        claims = attributes.get("custom:claims")
        self.custom_claims = json.loads(claims) if claims else None
        self.provider_data = []


class ListUsersPage:
    """auth.ListUsersPage."""

    def __init__(self, users, token, fetch):
        self.users, self.next_page_token, self._fetch = users, token, fetch

    @property
    def has_next_page(self):
        return bool(self.next_page_token)

    def get_next_page(self):
        return self._fetch(self.next_page_token) if self.has_next_page else None

    def iterate_all(self):
        page = self
        while page is not None:
            yield from page.users
            page = page.get_next_page()


class UidIdentifier(_model("_Uid", "uid")):
    """auth.UidIdentifier."""


class EmailIdentifier(_model("_Email", "email")):
    """auth.EmailIdentifier."""


class PhoneIdentifier(_model("_Phone", "phone_number")):
    """auth.PhoneIdentifier."""


class GetUsersResult:
    """auth.GetUsersResult."""

    def __init__(self, users, not_found):
        self.users, self.not_found = users, not_found


class DeleteUsersResult:
    """auth.DeleteUsersResult."""

    def __init__(self, deleted):
        self.success_count, self.failure_count, self.errors = deleted, 0, []


AUTH_MODELS = (UserRecord, ListUsersPage, UidIdentifier, EmailIdentifier, PhoneIdentifier, GetUsersResult,
               DeleteUsersResult)


def _refused(where, error=FailedPreconditionError):
    """A management function: it exists and says where the same thing is set."""
    def made(name):
        def refused(*args, **kwargs):
            raise error(f"{name} is a management operation and is not run from code: {where}")

        refused.__name__ = name
        return refused

    return made


def _unsimulated(what):
    def method(*args, **kwargs):
        raise FailedPreconditionError(f"{what} is not simulated")

    return method


def _attributes(given):
    """The pool's attributes of the keywords of create_user and update_user."""
    out = {}
    for key, value in given.items():
        if key not in _FIELDS:
            raise ValueError(f"Unsupported argument: {key!r}")
        if value is not None:
            out[_FIELDS[key]] = str(value).lower() if isinstance(value, bool) else str(value)
    return out


def build(world):
    """{name: module} of `firebase_admin` and `messaging` for this world."""
    find, parts, send_to = managed.road(world, "notification", "sender", "notify")
    _, pools, pool_call = managed.road(world, "identity", "user pool", "identity")

    def one(listing, noun):
        found = listing()
        if len(found) != 1:
            raise InvalidArgumentError(f"this library names no {noun}: draw one Google Cloud {noun} part")
        return found[0]

    # ---- messaging ---------------------------------------------------------------------------------------------------
    def push(message):
        """(address, the notification part's message) of one Message, checked as the SDK checks it."""
        if not isinstance(message, Message):
            raise ValueError("Message must be an instance of messaging.Message class.")
        targets = [t for t in (message.token, message.topic, message.condition, message.fid) if t is not None]
        if len(targets) != 1:
            raise ValueError("Exactly one of token, topic, fid or condition must be specified.")
        if message.condition is not None:
            raise InvalidArgumentError("topic conditions are not simulated")
        data = message.data
        if data is not None and not all(isinstance(k, str) and isinstance(v, str) for k, v in data.items()):
            raise ValueError("Message.data must not contain non-string values.")
        to = message.token or message.fid or f"/topics/{str(message.topic).removeprefix('/topics/')}"
        note = message.notification
        out = {"to": to, "body": (note and note.body) or ""}
        if note and note.title:
            out["title"] = note.title
        if data:
            out["data"] = dict(data)
        return to, out

    def failure(code, message):
        cls = {"EndpointDisabled": UnregisteredError, "Throttling": QuotaExceededError}.get(code, InvalidArgumentError)
        return cls("Requested entity was not found." if cls is UnregisteredError else message)

    def post(op, argument):
        try:
            return send_to(one(parts, "sender"), op, (argument,))
        except (ReadTimeoutError, EndpointConnectionError) as err:
            raise _down(err) from None
        except (common.errors.ServiceUnavailable, common.errors.DeadlineExceeded) as err:
            raise (DeadlineExceededError if err.code == 504 else UnavailableError)(err.message, err) from None
        except common.errors.GoogleAPICallError as err:
            code = "EndpointDisabled" if "cannot be reached" in err.message else \
                "Throttling" if err.code == 429 else "InvalidParameter"
            raise failure(code, err.message) from None
        except ClientError as err:
            raise failure(err.response["Error"]["Code"], err.response["Error"]["Message"]) from None

    def named(reply):
        return f"projects/{common.PROJECT}/messages/{reply['MessageId']}"

    def check_dry(dry_run):
        if dry_run:
            raise FailedPreconditionError("dry_run is not simulated")

    def send(message, dry_run=False, app=None):
        check_dry(dry_run)
        return named(post("send_push", push(message)[1]))

    def send_each(messages, dry_run=False, app=None):
        check_dry(dry_run)
        if not isinstance(messages, list):
            raise ValueError("messages must be a list of messaging.Message instances.")
        if len(messages) > _EACH:
            raise ValueError(f"messages must not contain more than {_EACH} elements.")
        batch = [("push", push(m)[1]) for m in messages]
        out = []
        for at in range(0, len(batch), 50):
            chunk = batch[at:at + 50]
            # Why caught: the SDK sends one request a message and reports each failure in its response, so a chunk
            # that fails here must not raise, and what was sent before stays reported
            try:
                reply = post("send_batch", chunk)
            except FirebaseError as err:
                out += [SendResponse(None, err) for _ in chunk]
                continue
            done = {e["Id"]: SendResponse({"name": named(e)}, None) for e in reply["Successful"]}
            done.update({e["Id"]: SendResponse(None, failure(e["Code"], e["Message"])) for e in reply["Failed"]})
            out += [done[str(i)] for i in range(len(done))]
        return BatchResponse(out)

    def send_each_for_multicast(multicast_message, dry_run=False, app=None):
        if not isinstance(multicast_message, MulticastMessage):
            raise ValueError("multicast_message must be an instance of messaging.MulticastMessage class.")
        m = multicast_message
        return send_each([Message(token=t, data=m.data, notification=m.notification)
                          for t in [*(m.tokens or []), *(m.fids or [])]], dry_run, app)

    async def send_each_async(messages, dry_run=False, app=None):
        return send_each(messages, dry_run, app)

    async def send_each_for_multicast_async(multicast_message, dry_run=False, app=None):
        return send_each_for_multicast(multicast_message, dry_run, app)

    sending = {f.__name__: f for f in (send, send_each, send_each_for_multicast, send_each_async,
                                       send_each_for_multicast_async)}
    for name in ("subscribe_to_topic subscribe_to_topic_async subscribe_to_topic_legacy unsubscribe_from_topic "
                 "unsubscribe_from_topic_async unsubscribe_from_topic_legacy").split():
        sending[name] = _refused(f"topic subscriptions are not simulated; {_PUSH}")(name)
    messaging = common.namespace("messaging", {
        **sending, **{c.__name__: c for c in (Message, MulticastMessage, Notification, SendResponse, BatchResponse,
                                              UnregisteredError, QuotaExceededError, SenderIdMismatchError,
                                              ThirdPartyAuthError, *PLATFORM)}})

    # ---- auth ----------------------------------------------------------------------------------------------------------
    def ask(op, *args):
        try:
            return pool_call(one(pools, "user pool"), op, args)
        except (ReadTimeoutError, EndpointConnectionError) as err:
            raise _down(err) from None
        except common.errors.GoogleAPICallError as err:
            if err.code in (503, 504):
                raise (DeadlineExceededError if err.code == 504 else UnavailableError)(err.message, err) from None
            raise _auth_error(err) from None

    def _auth_error(err):
        text = err.message
        for words, cls in (("User does not exist", UserNotFoundError), ("User already exists", UidAlreadyExistsError),
                           ("email is in use", EmailAlreadyExistsError),
                           ("phone number is in use", PhoneNumberAlreadyExistsError),
                           ("has expired", ExpiredIdTokenError), ("has been revoked", RevokedIdTokenError),
                           ("User is disabled", UserDisabledError), ("Invalid Access Token", InvalidIdTokenError)):
            if words in text:
                return cls(text)
        return InvalidArgumentError(text)

    def uid_of(uid):
        if not isinstance(uid, str) or not uid or len(uid) > 128:
            raise ValueError(f"Invalid uid: {uid!r}. UID must be a non-empty string with no more than 128 characters.")
        return uid

    def record(reply):
        return UserRecord(reply["Username"], {a["Name"]: a["Value"] for a in reply["UserAttributes"]})

    def password_of(password):
        if password is not None and (not isinstance(password, str) or len(password) < 6):
            raise ValueError("Invalid password string. Password must be a string at least 6 characters long.")
        return password

    # Why one place: set_custom_user_claims and update_user both write claims, under one size limit
    def claims_text(claims):
        text = json.dumps(claims)
        if len(text) > 1000:
            raise ValueError("Custom claims payload must not exceed 1000 characters.")
        return text

    made = [0]

    def create_user(**kwargs):
        kwargs.pop("app", None)
        uid = kwargs.pop("uid", None)
        if uid is None:
            made[0] += 1
            uid = f"katta-user-{made[0]:08d}"
        password = password_of(kwargs.pop("password", None))
        attributes = _attributes(kwargs)
        ask("sign_up", uid_of(uid), password, attributes, True)
        return UserRecord(uid, attributes)

    def get_user(uid, app=None):
        return record(ask("admin_get_user", uid_of(uid)))

    def get_user_by_email(email, app=None):
        return record(ask("admin_get_user", email, "email"))

    def get_user_by_phone_number(phone_number, app=None):
        return record(ask("admin_get_user", phone_number, "phone_number"))

    def update_user(uid, **kwargs):
        kwargs.pop("app", None)
        password = password_of(kwargs.pop("password", None))
        claims = kwargs.pop("custom_claims", None)
        attributes = _attributes(kwargs)
        if claims is not None:
            attributes["custom:claims"] = claims_text(claims)
        return record(ask("admin_update_attributes", uid_of(uid), attributes, password, True))

    def set_custom_user_claims(uid, custom_claims, app=None):
        claims = claims_text(custom_claims) if custom_claims else ""
        ask("admin_update_attributes", uid_of(uid), {"custom:claims": claims}, None, True)

    def delete_user(uid, app=None):
        ask("admin_delete_user", uid_of(uid))

    def delete_users(uids, app=None):
        uids = [uid_of(u) for u in uids]
        if len(uids) > 1000:
            raise ValueError("`uids` parameter must have <= 1000 entries.")
        ask("admin_delete_users", uids)
        return DeleteUsersResult(len(uids))

    def list_users(page_token=None, max_results=1000, app=None):
        if not 1 <= max_results <= 1000:
            raise ValueError("max_results must be a positive integer not greater than 1000")
        users = ask("list_users")["users"]
        start = int(page_token or 0)
        page = [UserRecord(u["Username"], {a["Name"]: a["Value"] for a in u["Attributes"]})
                for u in users[start:start + max_results]]
        more = str(start + max_results) if start + max_results < len(users) else ""
        return ListUsersPage(page, more, lambda token: list_users(token, max_results))

    def get_users(identifiers, app=None):
        identifiers = list(identifiers)
        if len(identifiers) > 100:
            raise ValueError("`identifiers` parameter must have <= 100 entries.")
        everyone = list(list_users().iterate_all()) if identifiers else []
        found, missing = [], []
        for wanted in identifiers:
            (field, value), = vars(wanted).items()
            match = next((u for u in everyone if getattr(u, field) == value), None)
            (found if match else missing).append(match or wanted)
        return GetUsersResult(found, missing)

    def verify_id_token(id_token, app=None, check_revoked=False, clock_skew_seconds=0):
        if not isinstance(id_token, (str, bytes)) or not id_token:
            raise ValueError(f"Illegal ID token provided: {id_token!r}. ID token must be a non-empty string.")
        token = id_token.decode() if isinstance(id_token, bytes) else id_token
        # Why: a session cookie is another kind of token and is not accepted as an ID token
        if token.startswith("sc-"):
            raise InvalidIdTokenError("verify_id_token() expects an ID token, but was given a session cookie.")
        return claims_of(token, check_revoked)

    # Why shared: an ID token and a session cookie are checked the same two ways and carry the same claims
    def claims_of(token, check_revoked):
        # Why two roads: the SDK checks the signature itself; only check_revoked asks the service for the user
        reply = ask("get_user", token, True) if check_revoked else ask("verify_token", token)
        user = record(reply)
        claims = {"uid": user.uid, "sub": user.uid, "user_id": user.uid, "iat": reply["Issued"], "exp": reply["Expires"],
                  "auth_time": reply["Issued"], "aud": common.PROJECT,
                  "iss": f"https://securetoken.google.com/{common.PROJECT}", **(user.custom_claims or {})}
        if user.email:
            claims.update(email=user.email, email_verified=user.email_verified)
        if user.display_name:
            claims["name"] = user.display_name
        return claims

    def create_session_cookie(id_token, expires_in, app=None):
        token = id_token.decode() if isinstance(id_token, bytes) else id_token
        if not isinstance(token, str) or not token:
            raise ValueError(f"Illegal ID token provided: {id_token!r}. ID token must be a non-empty string.")
        seconds = expires_in.total_seconds() if isinstance(expires_in, datetime.timedelta) else expires_in
        # Why these bounds: Firebase takes a cookie life of 5 minutes to 2 weeks
        if isinstance(seconds, bool) or not isinstance(seconds, (int, float)) or not 300 <= seconds <= 1_209_600:
            raise ValueError(f"Illegal expiry duration: {expires_in!r}. It must be from 5 minutes to 14 days.")
        return ask("admin_session_cookie", token, int(seconds))["SessionCookie"].encode()

    def verify_session_cookie(session_cookie, check_revoked=False, app=None, clock_skew_seconds=0):
        cookie = session_cookie.decode() if isinstance(session_cookie, bytes) else session_cookie
        if not isinstance(cookie, str) or not cookie:
            raise ValueError(f"Illegal session cookie provided: {session_cookie!r}. It must be a non-empty string.")
        if not cookie.startswith("sc-"):
            raise InvalidSessionCookieError("verify_session_cookie() expects a session cookie.")
        try:
            return claims_of(cookie, check_revoked)
        except ExpiredIdTokenError as err:
            raise ExpiredSessionCookieError(str(err)) from None
        except RevokedIdTokenError as err:
            raise RevokedSessionCookieError(str(err)) from None
        except InvalidIdTokenError as err:
            raise InvalidSessionCookieError(str(err)) from None

    def revoke_refresh_tokens(uid, app=None):
        ask("admin_revoke", uid_of(uid))

    # Why no request: the Admin SDK signs a custom token itself; nothing here exchanges one for an ID token
    def create_custom_token(uid, developer_claims=None, app=None):
        return f"katta-custom-token.{uid_of(uid)}".encode()

    functions = {f.__name__: f for f in (
        create_user, get_user, get_user_by_email, get_user_by_phone_number, update_user, set_custom_user_claims,
        delete_user, delete_users, list_users, get_users, verify_id_token, revoke_refresh_tokens, create_custom_token,
        create_session_cookie, verify_session_cookie)}
    for name, what in (("generate_email_verification_link", "an email link"),
                       ("generate_password_reset_link", "an email link"),
                       ("generate_sign_in_with_email_link", "an email link"),
                       ("import_users", "importing password hashes")):
        functions[name] = _with_parameters(_unsimulated(what), _SIGNATURES[name])
    for name in ("create_oidc_provider_config create_saml_provider_config delete_oidc_provider_config "
                 "delete_saml_provider_config get_oidc_provider_config get_saml_provider_config "
                 "list_saml_provider_configs update_oidc_provider_config update_saml_provider_config").split():
        functions[name] = _refused(f"sign-in providers are not simulated; {_USERS}")(name)
    auth = common.namespace("auth", {**functions, **{c.__name__: c for c in (*AUTH_MODELS, *AUTH_ERRORS)}})

    # ---- the app -------------------------------------------------------------------------------------------------------
    class App:
        """firebase_admin.App: nothing is configured by it."""

        def __init__(self, name="[DEFAULT]"):
            self.name, self.project_id = name, common.PROJECT

    apps = {}

    def initialize_app(credential=None, options=None, name="[DEFAULT]"):
        if name in apps:
            raise ValueError(f"The {'default ' if name == '[DEFAULT]' else ''}Firebase app already exists.")
        apps[name] = App(name)
        return apps[name]

    def get_app(name="[DEFAULT]"):
        if name not in apps:
            raise ValueError("The default Firebase app does not exist. Make sure to initialize the SDK by calling "
                             "initialize_app().")
        return apps[name]

    def delete_app(app):
        apps.pop(app.name, None)

    credentials = common.namespace("credentials", {n: common.Credentials for n in
                                                   ("Certificate", "ApplicationDefault", "RefreshToken")})
    exceptions = common.namespace("exceptions", {c.__name__: c for c in (FirebaseError, *EXCEPTIONS)})
    admin = common.namespace("firebase_admin", {
        "initialize_app": initialize_app, "get_app": get_app, "delete_app": delete_app, "App": App,
        "credentials": credentials, "exceptions": exceptions, "messaging": messaging, "auth": auth})
    return {"firebase_admin": admin, "messaging": messaging}


# Why written out: a refusal must still take the arguments the SDK's function has
_SIGNATURES = {"generate_email_verification_link": "email action_code_settings app",
               "generate_password_reset_link": "email action_code_settings app",
               "generate_sign_in_with_email_link": "email action_code_settings app",
               "import_users": "users hash_alg app"}


def _with_parameters(function, names):
    function.__signature__ = inspect.Signature([inspect.Parameter(n, inspect.Parameter.POSITIONAL_OR_KEYWORD,
                                                                  default=None) for n in names.split()])
    return function
