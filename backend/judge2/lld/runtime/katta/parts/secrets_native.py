"""What the secret store does only for boto3's Secrets Manager and KMS clients (cloud/aws/secrets*.py, kms.py): batch
reads, listings, descriptions, idempotent puts and the key material of the KMS stand-ins.

Why apart from secrets.py: `secrets_manager("name")` needs none of it, and its behaviour must not change. Every read op
starts with `get_`, so the meter and the engine count it as a read.
"""

from .managed import extends
from .secrets import SecretsPart

# Why kept: Google numbers a secret's versions, so the part's own steps are wrapped to count and to report them
_ADD, _GET = SecretsPart._add, SecretsPart._do_get_secret_value
_PUT, _ROTATE = SecretsPart._do_put_secret_value, SecretsPart._do_rotate_secret


@extends(SecretsPart)
class SecretsNative:
    """Added to SecretsPart; uses its versions, limit and counters."""

    def _total(self, name):
        """How many values the secret has had. Why counted apart: old versions are dropped from the list."""
        return self.__dict__.setdefault("_totals", {}).get(name, len(self._secrets[name]))

    def _add(self, name, value):
        before = self._total(name) if name in self._secrets else 0
        vid = _ADD(self, name, value)
        self.__dict__.setdefault("_totals", {})[name] = before + 1
        return vid

    def _number(self, reply):
        """A write's reply with the new version's number."""
        return {**reply, "Number": self._total(reply["Name"])}

    def _do_put_secret_value(self, secret, value, numbered=False):
        reply = _PUT(self, secret, value)
        return self._number(reply) if numbered else reply

    def _do_rotate_secret(self, secret, numbered=False):
        reply = _ROTATE(self, secret)
        return self._number(reply) if numbered else reply

    def _do_get_secret_value(self, secret, version_id, stage, numbered=False):
        """With `numbered`, `version_id` is a version's number (None for the stage) and the reply carries it."""
        if self._kms:
            self._refuse("AccessDeniedException", "Key material never leaves Cloud KMS: call encrypt, decrypt or sign",
                         "GetSecretValue")
        if not numbered:
            reply = _GET(self, secret, version_id, stage)
            self._usable(secret, next(at for at, v in self._numbered(secret) if v == reply["VersionId"]))
            return reply
        held = self._secrets.get(secret, [])
        first = self._total(secret) - len(held) + 1 if held else 1
        if version_id is not None:
            at = version_id - first
            version_id = held[at][0] if 0 <= at < len(held) else "gone"
        reply = _GET(self, secret, version_id, stage)
        number = first + [v[0] for v in held].index(reply["VersionId"])
        self._usable(secret, number)
        return {**reply, "Number": number}

    def _numbered(self, secret):
        """(number, version id) of each version still kept."""
        held = self._secrets[secret]
        return enumerate((v[0] for v in held), self._total(secret) - len(held) + 1)

    def _usable(self, secret, number):
        """Why checked on every read: a disabled or destroyed version must stop working, whichever client asks."""
        state = self.__dict__.get("_states", {}).get((secret, number))
        if state:
            self._refuse("SecretVersionState", f"Secret version {number} of {secret} is in {state} state",
                         "GetSecretValue")

    def _do_set_version_state(self, secret, number, state):
        """Google's disable, enable and destroy of one version (None is the latest); `state` None is enabled."""
        self._versions(secret, "UpdateSecretVersion")
        kept = dict(self._numbered(secret))
        number = max(kept) if number is None else number
        if number not in kept:
            self._refuse("ResourceNotFoundException", "Secret Version not found.", "UpdateSecretVersion")
        states = self.__dict__.setdefault("_states", {})
        # Why final: the data of a destroyed version is gone
        if states.get((secret, number)) == "DESTROYED":
            self._refuse("SecretVersionState", f"Secret version {number} of {secret} is in DESTROYED state",
                         "UpdateSecretVersion")
        states[(secret, number)] = state
        self._stats["writes"] += 1
        return {"Number": number}

    def _read(self, op):
        """One request against the reads a second. Why the same counter as GetSecretValue: one quota for the store."""
        second = self._clock.now_ms // 1000
        if second != self._second:
            self._second, self._count = second, 0
        self._count += 1
        if self._count > self._limit:
            self._stats["throttled"] += 1
            self._refuse("ThrottlingException", "Rate exceeded", op)
        self._stats["reads"] += 1

    def _describe(self, secret):
        """Name, dates and the staging labels of each version, never a value."""
        versions = self._secrets[secret]
        stages = {versions[-1][0]: ["AWSCURRENT"]}
        if len(versions) > 1:
            stages[versions[-2][0]] = ["AWSPREVIOUS"]
        return {"Name": secret, "CreatedDate": self._date(versions[0][2]), "LastChangedDate": self._date(versions[-1][2]),
                "Total": self._total(secret),
                # Why by number: Google shows each version's state
                "States": {n: state for (name, n), state in self.__dict__.get("_states", {}).items() if name == secret},
                "versions": [(vid, stages.get(vid, []), self._date(made)) for vid, _, made in versions]}

    def _do_get_describe(self, secret):
        self._versions(secret, "DescribeSecret")
        self._read("DescribeSecret")
        return self._describe(secret)

    def _do_get_list(self):
        self._read("ListSecrets")
        return {"secrets": [self._describe(name) for name in sorted(self._secrets)]}

    def _do_get_batch(self, names):
        """One request for many secrets; a name that is not there fails alone."""
        self._read("BatchGetSecretValue")
        found = []
        for name in names:
            versions = self._secrets.get(name)
            if versions is not None:
                vid, value, made = versions[-1]
                found.append({"Name": name, "VersionId": vid, "SecretString": value,
                              "VersionStages": ["AWSCURRENT"], "CreatedDate": self._date(made)})
        return {"found": found, "missing": [n for n in names if n not in self._secrets]}

    def _do_put_token(self, secret, value, token):
        """PutSecretValue with a ClientRequestToken, which names the version: the same token and value again is the same
        version (a retry), another value under it is refused."""
        for vid, held, _ in self._versions(secret, "PutSecretValue"):
            if vid == token:
                if held != value:
                    self._refuse("ResourceExistsException", f"A resource with the ID {token} already exists with a "
                                 "different value.", "PutSecretValue")
                return {"Name": secret, "VersionId": vid, "VersionStages": ["AWSCURRENT"]}
        reply = self._do_put_secret_value(secret, value)
        versions = self._secrets[secret]
        versions[-1] = (token, value, versions[-1][2])
        return {**reply, "VersionId": token}

    def _do_get_key(self, name, version_id):
        """The key material of a KMS stand-in: the sample value of a secret, and a number never given before, from which
        data keys and nonces are made (the same on every run). `version_id` None is the current version."""
        versions = self._secrets.get(name)
        if versions is None:
            self._refuse("NotFoundException", f"Alias or key '{name}' is not found.", "Encrypt")
        self._read("Encrypt")
        first = self._total(name) - len(versions) + 1
        for at in range(len(versions) - 1, -1, -1):
            vid, value, _ = versions[at]
            # Why a number too: Google names a key version by its number
            if version_id in (None, vid, first + at):
                self._nonce = getattr(self, "_nonce", 0) + 1
                return {"VersionId": vid, "material": value, "nonce": self._nonce, "Number": first + at,
                        "Primary": at == len(versions) - 1}
        self._refuse("InvalidCiphertextException", "the key version of this ciphertext is gone", "Decrypt")
