"""The secret store simulator: named secret values with versions and rotation (shaped on AWS Secrets Manager).

The file is `<name>.yaml`:
    secrets:                   # the values are samples; never write a real secret in a design
      db_password: sample-password
    rate_limit_per_s: 10000    # reads a second; only lower than the provider allows

A rotation makes a new version; the one before stays readable as AWSPREVIOUS. Not modelled: rotation functions that
change the password in the database too, resource policies, KMS keys and deletion.
"""

from .base import PartConfigError, config_line
from .managed import ManagedPart, refusal, settings
from .registry import register


@register("secrets")
class SecretsPart(ManagedPart):
    def __init__(self, name, spec, env):
        super().__init__(name, env, env.latency["call_ms"])
        self._lat = env.latency
        # Why noted: a KMS key is kept here as a sample value, which no call may read back
        self._kms = spec.get("component") == "gcp.cloud-kms"
        config = settings(spec, {"secrets", "rate_limit_per_s"})
        most = self._lat["reads_per_s"]
        self._limit = config.get("rate_limit_per_s", most)
        # Why taken down and not refused: saved designs hold the old starter lines' 10000 or 2000, above some services'
        # limits (services.yaml); the service would simply allow its own
        if type(self._limit) is int and self._limit > most:
            self._limit = int(most)
        if type(self._limit) is not int or self._limit < 1:
            raise PartConfigError(f"rate_limit_per_s is a whole number from 1 to {most}",
                                  config_line(spec.get("lines"), "rate_limit_per_s"))
        values = config.get("secrets") or {}
        if not isinstance(values, dict) or not all(isinstance(v, str) and 0 < len(v) <= self._lat["value_max"]
                                                   for v in values.values()):
            raise PartConfigError("secrets is a list of name: sample value (text)", config_line(spec.get("lines"), "secrets"))
        self._secrets = {}        # name -> [(version id, value, made at sim ms)], newest last
        self._made = 0
        for key, value in values.items():
            self._add(str(key), value)
        self._second, self._count = None, 0
        self._stats = {"reads": 0, "writes": 0, "throttled": 0}

    def _add(self, name, value):
        self._made += 1
        versions = self._secrets.setdefault(name, [])
        versions.append((f"v{self._made}", value, self._clock.now_ms))
        del versions[:-self._lat["versions_max"]]
        return versions[-1][0]

    def handle(self, request, ctx):
        ctx.operation = request.op
        self._open(ctx)
        return getattr(self, "_do_" + request.op)(*request.args)

    def _versions(self, secret, op):
        found = self._secrets.get(secret)
        if found is None:
            self._refuse("ResourceNotFoundException", "Secrets Manager can't find the specified secret.", op)
        return found

    def _refuse(self, code, message, op):
        raise refusal(code, message, op)

    def _do_get_secret_value(self, secret, version_id, stage):
        second = self._clock.now_ms // 1000
        if second != self._second:
            self._second, self._count = second, 0
        self._count += 1
        if self._count > self._limit:
            self._stats["throttled"] += 1
            self._refuse("ThrottlingException", "Rate exceeded", "GetSecretValue")
        versions = self._versions(secret, "GetSecretValue")
        labels = {versions[-1][0]: "AWSCURRENT"}
        if len(versions) > 1:
            labels[versions[-2][0]] = "AWSPREVIOUS"
        for vid, value, made in versions:
            if (vid == version_id) if version_id else (labels.get(vid) == stage):
                self._stats["reads"] += 1
                return {"Name": secret, "VersionId": vid, "SecretString": value,
                        "VersionStages": [labels[vid]] if vid in labels else [], "CreatedDate": self._date(made)}
        self._refuse("ResourceNotFoundException", "Secrets Manager can't find that version of the secret.", "GetSecretValue")

    def _do_put_secret_value(self, secret, value):
        self._versions(secret, "PutSecretValue")
        if len(value) > self._lat["value_max"]:
            self._refuse("InvalidParameterException", "The secret value is too long", "PutSecretValue")
        self._stats["writes"] += 1
        return {"Name": secret, "VersionId": self._add(secret, value), "VersionStages": ["AWSCURRENT"]}

    def _do_rotate_secret(self, secret):
        """A new sample value made from the old one. Why visible in it: a test must be able to tell them apart."""
        base = self._versions(secret, "RotateSecret")[-1][1].split("-rotated-")[0]
        self._stats["writes"] += 1
        return {"Name": secret, "VersionId": self._add(secret, f"{base}-rotated-{self._made}")}

    # Why nothing is emptied: the values come from the file, as a settings store's do
    def flush(self):
        pass

    # Why version ids only: a snapshot is shown on screens, and a secret is not for showing
    def snapshot(self):
        return {"secrets": {name: [v[0] for v in versions] for name, versions in self._secrets.items()}}

    def sizes(self):
        return {"secrets": len(self._secrets)}

    def stats(self):
        return dict(self._stats)
