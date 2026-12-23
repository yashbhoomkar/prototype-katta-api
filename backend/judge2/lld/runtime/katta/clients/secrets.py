"""`secrets_manager(name)`: the reader's client of a secret store, shaped like boto3's `secretsmanager` client."""

from .managed import factory, text


class SecretsClient:
    __slots__ = ("_call",)

    def __init__(self, call):
        self._call = call

    def get_secret_value(self, SecretId, VersionId=None, VersionStage="AWSCURRENT"):
        return self._call("get_secret_value", text(SecretId, "GetSecretValue", "SecretId"), VersionId, VersionStage)

    def put_secret_value(self, SecretId, SecretString):
        return self._call("put_secret_value", text(SecretId, "PutSecretValue", "SecretId"),
                          text(SecretString, "PutSecretValue", "SecretString"))

    def rotate_secret(self, SecretId):
        return self._call("rotate_secret", text(SecretId, "RotateSecret", "SecretId"))


def make_secrets_client(world):
    return factory(world, "secrets", "secrets_manager", SecretsClient)
