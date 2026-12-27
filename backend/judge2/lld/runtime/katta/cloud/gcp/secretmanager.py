"""`from katta.gcp import secretmanager`: google-cloud-secret-manager 2.34 over the secret store parts. The secrets are
those of a part's file; their values are text.

Reading the latest version, adding a version and rotating are the calls `secrets_manager("name")` makes, so state, cost
and time are the same through both. A version's number counts the values the secret has had; a version can be disabled,
enabled and destroyed. Secrets are not created, deleted or relabelled while a design runs. Signatures were read from the installed SDK (2026-12-24).
"""

import re

from ...parts import secrets_native  # noqa: F401  (adds numbered versions to the part)
from .. import common as shared
from . import common, errors, managed

_WHERE = "secrets are declared in the secret store's file (.yaml)"
_SECRET = re.compile(r"projects/[^/]+(?:/locations/[^/]+)?/secrets/([^/]+)(?:/versions/([^/]+))?$")

SecretPayload = managed.proto("SecretPayload", "data data_crc32c")
Secret = managed.proto("Secret", "name replication create_time labels{} topics* expire_time ttl etag rotation "
                       "version_aliases{} annotations{} version_destroy_ttl customer_managed_encryption tags{} "
                       "secret_type policy_member state")
SecretVersion = managed.proto("SecretVersion", "name create_time destroy_time state replication_status etag "
                              "client_specified_payload_checksum scheduled_destroy_time customer_managed_encryption",
                              State=common.Enum("State", "STATE_UNSPECIFIED ENABLED DISABLED DESTROYED", start=0))
AccessSecretVersionResponse = managed.proto("AccessSecretVersionResponse", "name payload")
MESSAGES = (SecretPayload, Secret, SecretVersion, AccessSecretVersionResponse)


def holders(parts, name):
    """The secret store parts that hold a secret of this name."""
    return [(pname, name) for pname, part in parts if name in part._secrets]


def build(world):
    """{name: module} of `secretmanager` and `secretmanager_v1` for this world."""
    find, parts, call = managed.road(world, "secrets", "secret", "secrets_manager", holders)

    # Why one reader of names: every method takes a full resource name, and a wrong shape is Google's 400
    def resource(args, field, version=False):
        text = str(managed.need(args, field))
        found = _SECRET.match(text)
        if found is None or (found[2] is None) == version:
            shape = "projects/*/secrets/*" + ("/versions/*" if version else "")
            raise errors.InvalidArgument(f"The provided {field} [{text}] does not match the expected format [{shape}].")
        return found[1], found[2], text[:found.start(2) - len("/versions/")] if found[2] else text

    def at(secret, shown):
        part = find(secret)
        if part is None:
            raise errors.NotFound(f"Secret [{shown}] not found or has no versions.")
        return part

    def version_of(base, number, made, state=None):
        return SecretVersion(name=f"{base}/versions/{number}", create_time=made,
                             state=getattr(SecretVersion.State, state or "ENABLED"))

    def access(self, args):
        secret, version, base = resource(args, "name", version=True)
        part = at(secret, base)
        if version != "latest" and not version.isdigit():
            raise errors.NotFound(f"Secret Version [{args['name']}] not found.")
        number = None if version == "latest" else int(version)
        reply = call(part, "get_secret_value", (secret, number, "AWSCURRENT", True))
        data = reply["SecretString"].encode()
        return AccessSecretVersionResponse(name=f"{base}/versions/{reply['Number']}",
                                           payload=SecretPayload(data=data, data_crc32c=managed.crc32c(data)))

    def add(self, args):
        secret, _, base = resource(args, "parent")
        payload = managed.need(args, "payload")
        payload = payload if isinstance(payload, SecretPayload) else SecretPayload(payload)
        data = payload.data
        if not isinstance(data, (bytes, bytearray)) or not data:
            raise errors.InvalidArgument("payload.data must be non-empty bytes")
        # Why in bytes: the documented 64 KiB is of the payload, and one character can be four bytes
        if len(data) > 65536:
            raise errors.InvalidArgument("The payload is larger than 65536 bytes.")
        if payload.data_crc32c is not None and payload.data_crc32c != managed.crc32c(data):
            raise errors.InvalidArgument("The data_crc32c does not match the payload data.")
        try:
            text = bytes(data).decode()
        except UnicodeDecodeError:
            raise errors.InvalidArgument("this simulation keeps text secrets only: send UTF-8 bytes") from None
        reply = call(at(secret, base), "put_secret_value", (secret, text, True))
        out = version_of(base, reply["Number"], None)
        out.client_specified_payload_checksum = payload.data_crc32c is not None
        return out

    def rotate(self, args):
        secret, _, base = resource(args, "parent")
        reply = call(at(secret, base), "rotate_secret", (secret, True))
        return version_of(base, reply["Number"], None)

    # Why one description: a secret, a version and the version list are one request of the part
    def described(secret, base):
        facts = call(at(secret, base), "get_describe", (secret,))
        first = facts["Total"] - len(facts["versions"]) + 1
        return facts, [(first + i, made, facts["States"].get(first + i))
                       for i, (_, _, made) in enumerate(facts["versions"])]

    def get_secret(self, args):
        secret, _, base = resource(args, "name")
        facts, _ = described(secret, base)
        return Secret(name=base, create_time=facts["CreatedDate"])

    def get_version(self, args):
        secret, version, base = resource(args, "name", version=True)
        _, versions = described(secret, base)
        for number, made, state in versions:
            if (version == "latest" and number == versions[-1][0]) or version == str(number):
                return version_of(base, number, made, state)
        raise errors.NotFound(f"Secret Version [{args['name']}] not found.")

    def listed(args, items, field):
        if args.get("filter"):
            raise errors.InvalidArgument("filter is not simulated")
        return common.Pager(lambda token: common.paged(items, token, args.get("page_size"), field),
                            field, args.get("page_token"))

    def list_versions(self, args):
        secret, _, base = resource(args, "parent")
        _, versions = described(secret, base)
        return listed(args, [version_of(base, *v) for v in reversed(versions)], "versions")

    def list_secrets(self, args):
        parent = str(managed.need(args, "parent"))
        rows = sorted((facts["Name"], facts["CreatedDate"]) for part in parts()
                      for facts in call(part, "get_list")["secrets"])
        return listed(args, [Secret(name=f"{parent}/secrets/{name}", create_time=made) for name, made in rows],
                      "secrets")

    def create(self, args):
        name = str(managed.need(args, "secret_id"))
        if find(name) is not None:
            raise errors.AlreadyExists(f"Secret [{args.get('parent')}/secrets/{name}] already exists.")
        raise errors.FailedPrecondition(f"a secret is not created while the design runs: {_WHERE}")

    # Why one maker: disable, enable and destroy differ only in the state they leave the version in
    def turned(state):
        def run(self, args):
            secret, version, base = resource(args, "name", version=True)
            if version != "latest" and not version.isdigit():
                raise errors.NotFound(f"Secret Version [{args['name']}] not found.")
            number = None if version == "latest" else int(version)
            reply = call(at(secret, base), "set_version_state", (secret, number, state))
            return version_of(base, reply["Number"], None, state)
        return run

    # Why a refusal each: run-time calls of the API that the store has nothing for
    def unsupported(what):
        def run(self, args):
            raise errors.FailedPrecondition(f"{what} is not simulated: {_WHERE}")
        return run

    class SecretManagerServiceClient(managed.Client):
        """secretmanager.SecretManagerServiceClient."""

        __slots__ = ()

        secret_path = staticmethod(lambda project, secret: f"projects/{project}/secrets/{secret}")
        secret_version_path = staticmethod(
            lambda project, secret, secret_version: f"projects/{project}/secrets/{secret}/versions/{secret_version}")

        # Why: the samples build a parent with it
        common_project_path = staticmethod(lambda project: f"projects/{project}")

    managed.methods(SecretManagerServiceClient, {
        "access_secret_version": ("name", access), "add_secret_version": ("parent payload", add),
        "rotate_secret": ("parent", rotate), "get_secret": ("name", get_secret),
        "get_secret_version": ("name", get_version),
        "list_secret_versions": ("parent ~page_size ~page_token ~filter", list_versions),
        "list_secrets": ("parent ~page_size ~page_token ~filter", list_secrets),
        "create_secret": ("parent secret_id secret", create),
        "delete_secret": ("name ~etag", unsupported("deleting a secret")),
        "destroy_secret_version": ("name ~etag", turned("DESTROYED")),
        "disable_secret_version": ("name ~etag", turned("DISABLED")),
        "enable_secret_version": ("name ~etag", turned(None)),
        "update_secret": ("secret update_mask", unsupported("changing a secret's labels or settings"))})
    shared.management(SecretManagerServiceClient, "cancel_operation enable_managed_rotation get_iam_policy get_location "
                      "get_operation list_locations list_operations set_iam_policy test_iam_permissions", _WHERE)
    names = {cls.__name__: cls for cls in (SecretManagerServiceClient, *MESSAGES)}
    return {module: common.namespace(module, names) for module in ("secretmanager", "secretmanager_v1")}
