"""The identity service simulator: a user pool that signs users up and in and issues, checks, refreshes and revokes
tokens (shaped on Amazon Cognito user pools).

The file is `<name>.yaml`, and may be empty:
    access_token_seconds: 3600   # how long an access token is good for, 300 to 86400
    refresh_token_days: 30       # how long a refresh token is good for, 1 to 3650

Tokens are opaque random text on the simulated clock: no cryptography is claimed. `verify_token` stands for the local
check of a signed token with the pool's public keys: it costs no request. `get_user` reads the user from the pool.
Not modelled: confirmation codes (a new user can sign in at once), MFA, password reset, groups and hosted sign-in pages.
"""

from .base import PartConfigError, config_line
from .managed import ManagedPart, refusal, settings
from .registry import register

# Why these: Cognito's own default lifetimes and its bounds for an access token
_DEFAULTS = {"access_token_seconds": (3600, 300, 86400), "refresh_token_days": (30, 1, 3650)}


@register("identity")
class IdentityPart(ManagedPart):
    def __init__(self, name, spec, env):
        super().__init__(name, env, env.latency["call_ms"])
        config = settings(spec, set(_DEFAULTS))
        # Why kept: IAM controls who may call AWS; it has no accounts for an app's users to sign up to or sign in with
        self._iam = spec.get("component") == "aws.iam"
        # Why apart: Firebase Authentication and Identity Platform fix both lifetimes, so a file that sets one asks for
        # a sign-in service that cannot be built
        self._google = spec.get("component") in ("gcp.firebase-authentication", "gcp.identity-platform")
        if self._google:
            for key, words in (("access_token_seconds", "an ID token lasts one hour, which cannot be changed"),
                               ("refresh_token_days", "refresh tokens do not expire by time: revoke them instead")):
                if config.get(key, _DEFAULTS[key][0]) != _DEFAULTS[key][0]:
                    raise PartConfigError(words, config_line(spec.get("lines"), key))
        for key, (default, low, high) in _DEFAULTS.items():
            value = config.get(key, default)
            if type(value) is not int or not low <= value <= high:
                raise PartConfigError(f"{key} is a whole number from {low} to {high}", config_line(spec.get("lines"), key))
            setattr(self, "_" + key, value)
        self._password_min = env.latency["password_min"]
        self._rand = env.rand.stream(f"identity:{name}")   # its own stream: tokens never shift the reader's draws
        self._users = {}      # username -> (password, attributes)
        self._access = {}     # token -> (username, expires ms, the refresh token it came from)
        self._refresh = {}    # token -> (username, expires ms)
        # Why apart from _access: a signed token carries its user and expiry, so revoking does not stop a local check
        self._issued = {}     # token -> (username, expires ms)
        self._stats = {"requests": 0, "refused": 0}

    def handle(self, request, ctx):
        ctx.operation = request.op
        self._open(ctx)
        self._stats["requests"] += 1
        if self._iam and request.op in ("sign_up", "initiate_auth"):
            self._refuse("AccessDeniedException", "IAM is not a user directory: it controls calls to AWS by roles and "
                         "policies; sign your app's users up in a Cognito user pool", request.op)
        return getattr(self, "_do_" + request.op)(*request.args)

    def _refuse(self, code, message, op):
        self._stats["refused"] += 1
        raise refusal(code, message, op)

    def _do_sign_up(self, username, password, attributes):
        if username in self._users:
            self._refuse("UsernameExistsException", "User already exists", "SignUp")
        if len(password) < self._password_min:
            self._refuse("InvalidPasswordException", "Password did not conform with policy: Password not long enough", "SignUp")
        self._users[username] = (password, attributes)
        return {"UserConfirmed": True, "UserSub": self._hex(32)}

    def _hex(self, digits):
        return f"{self._rand.getrandbits(digits * 4):0{digits}x}"

    def _issue(self, username, refresh):
        token = "at-" + self._hex(48)
        self._access[token] = (username, self._clock.now_ms + self._access_token_seconds * 1000, refresh)
        self._issued[token] = self._access[token][:2]
        return {"AccessToken": token, "IdToken": "id-" + self._hex(48),
                "ExpiresIn": self._access_token_seconds, "TokenType": "Bearer"}

    def _do_initiate_auth(self, flow, params):
        if flow == "USER_PASSWORD_AUTH":
            username = params.get("USERNAME")
            user = self._users.get(username)
            if user is None:
                self._refuse("UserNotFoundException", "User does not exist.", "InitiateAuth")
            if user[0] != params.get("PASSWORD"):
                self._refuse("NotAuthorizedException", "Incorrect username or password.", "InitiateAuth")
            refresh = "rt-" + self._hex(64)
            # Why no end at Google: only a revocation or an account change stops a refresh token
            lasts = float("inf") if self._google else self._refresh_token_days * 86_400_000
            self._refresh[refresh] = (username, self._clock.now_ms + lasts)
            return {"AuthenticationResult": {**self._issue(username, refresh), "RefreshToken": refresh}}
        if flow == "REFRESH_TOKEN_AUTH":
            token = params.get("REFRESH_TOKEN")
            held = self._refresh.get(token)
            if held is None or held[1] <= self._clock.now_ms:
                self._refuse("NotAuthorizedException", "Refresh Token has expired or been revoked", "InitiateAuth")
            return {"AuthenticationResult": self._issue(held[0], token)}
        self._refuse("InvalidParameterException", "AuthFlow is USER_PASSWORD_AUTH or REFRESH_TOKEN_AUTH here", "InitiateAuth")

    def _holder(self, token, op):
        held = self._access.get(token)
        if held is None:
            self._refuse("NotAuthorizedException", "Invalid Access Token", op)
        if held[1] <= self._clock.now_ms:
            self._refuse("NotAuthorizedException", "Access Token has expired", op)
        return held[0]

    # Why not a `_do_` operation: it is no request to the pool (world.py call_part answers it without one)
    def check_token(self, token):
        """What the app learns from a signed token by itself: who holds it and until when. A token that was revoked or
        whose user was deleted still passes until it expires, as a local check of a JWT does."""
        held = self._issued.get(token) if isinstance(token, str) else None
        if held is None:
            self._refuse("NotAuthorizedException", "Invalid Access Token", "VerifyToken")
        username, expires = held
        if expires <= self._clock.now_ms:
            self._refuse("NotAuthorizedException", "Access Token has expired", "VerifyToken")
        user = self._users.get(username)
        epoch = self._clock.epoch_ms - self._clock.now_ms
        # Why asked: a session cookie lives longer than an ID token, so its start is not one token life before its end
        issued = self.__dict__.get("_cookies", {}).get(token, expires - self._access_token_seconds * 1000)
        return {"Username": username,
                "UserAttributes": [{"Name": k, "Value": v} for k, v in (user[1] if user else {}).items()],
                "Issued": (epoch + issued) // 1000, "Expires": (epoch + expires) // 1000}

    def _do_get_user(self, token):
        username = self._holder(token, "GetUser")
        return {"Username": username,
                "UserAttributes": [{"Name": k, "Value": v} for k, v in self._users[username][1].items()]}

    def _do_revoke_token(self, token):
        """The refresh token and every access token made from it stop working. A token that is not there is fine."""
        if self._refresh.pop(token, None) is not None:
            self._access = {t: held for t, held in self._access.items() if held[2] != token}
        return {}

    def _do_global_sign_out(self, token):
        username = self._holder(token, "GlobalSignOut")
        self._access = {t: held for t, held in self._access.items() if held[0] != username}
        self._refresh = {t: held for t, held in self._refresh.items() if held[0] != username}
        return {}

    def flush(self):
        self._users.clear()
        self._access.clear()
        self._refresh.clear()
        # Why: an emptied pool has new keys too
        self._issued.clear()

    # Why no passwords or tokens: a snapshot is shown on screens and compared by tests
    def snapshot(self):
        return {"users": sorted(self._users)}

    def sizes(self):
        return {"users": len(self._users)}

    def stats(self):
        return dict(self._stats)
