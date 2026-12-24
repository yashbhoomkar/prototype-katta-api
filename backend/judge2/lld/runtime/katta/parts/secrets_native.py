"""What the secret store does only for boto3's Secrets Manager and KMS clients (cloud/aws/secrets*.py, kms.py): batch
reads, listings, descriptions, idempotent puts and the key material of the KMS stand-ins.

Why apart from secrets.py: `secrets_manager("name")` needs none of it, and its behaviour must not change. Every read op
starts with `get_`, so the meter and the engine count it as a read.
"""

from .managed import extends
from .secrets import SecretsPart


@extends(SecretsPart)
class SecretsNative:
    """Added to SecretsPart; uses its versions, limit and counters."""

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
        for vid, value, _ in reversed(versions):
            if version_id in (None, vid):
                self._nonce = getattr(self, "_nonce", 0) + 1
                return {"VersionId": vid, "material": value, "nonce": self._nonce}
        self._refuse("InvalidCiphertextException", "the key version of this ciphertext is gone", "Decrypt")
