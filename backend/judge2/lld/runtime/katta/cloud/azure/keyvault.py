"""azure-keyvault-secrets and -keys over the secret store parts: a secret, and a key, is one entry under `secrets:` of a
part's file (the sample value is the key material). A version is the part's version.

THE KEYS ARE NOT CRYPTOGRAPHY. A ciphertext hides the text from a casual look and notices that it was changed; a
signature is an HMAC of the sample value. They behave as Key Vault does for a design (only this key opens its
ciphertexts, a changed message is refused, a rotated key still opens old data) and protect nothing.

get_secret and set_secret are the calls `secrets_manager("name")` makes, so state, cost and time are the same through
both. Signatures follow azure-keyvault-secrets 4.12.0 and azure-keyvault-keys 4.12.0.
"""

import datetime as _dt
import enum
import hashlib
import hmac

from ...parts import secrets_native  # noqa: F401  (adds listings and key material to the part)
from ..common import management
from ..azure_wiring import label
from . import managed
from .common import ItemPaged, options
from .errors import HttpResponseError, ResourceNotFoundError, error

_FILE = "secrets and keys are declared under secrets: in the part's file ({part}.yaml)"
# Why a fixed start: a ciphertext of this stand-in is told from any other bytes by it
_MAGIC = b"KATTA-KV\x00"
# Why: the largest a Key Vault RSA key (4096 bits, OAEP-SHA256) can encrypt; more must be wrapped with a data key
_RSA_MAX = 446
_CERT_MANAGEMENT = ("backup_certificate begin_create_certificate begin_delete_certificate "
                    "begin_recover_deleted_certificate cancel_certificate_operation create_issuer "
                    "delete_certificate_operation delete_contacts delete_issuer get_certificate_operation "
                    "get_certificate_policy get_certificate_version get_contacts get_deleted_certificate get_issuer "
                    "import_certificate list_deleted_certificates list_properties_of_certificate_versions "
                    "list_properties_of_certificates list_properties_of_issuers merge_certificate "
                    "purge_deleted_certificate restore_certificate_backup set_contacts update_certificate_policy "
                    "update_certificate_properties update_issuer ")
_KEEPS_VALUES = "the simulated store keeps values only: {what} is not kept, so leave it out"


def holders(parts, name):
    """The secret store parts that hold a secret or key of this name."""
    return [(pname, name) for pname, part in parts if name in part._secrets]


class SecretProperties:
    """A secret's facts without its value; what listings give."""

    # Why keywords only: made by the clients, read by the reader
    def __init__(self, **facts):
        self.name = facts.get("name")
        self.version = facts.get("version")
        self.vault_url = facts.get("vault_url")
        self.id = f"{self.vault_url}/secrets/{self.name}" + (f"/{self.version}" if self.version else "")
        self.enabled = True
        self.created_on = facts.get("created_on")
        self.updated_on = facts.get("updated_on")
        self.content_type = self.tags = self.expires_on = self.not_before = self.key_id = None
        self.managed = self.previous_version = None
        self.recoverable_days, self.recovery_level = 90, "Recoverable+Purgeable"


class KeyVaultSecret:
    """One secret with its value, as get_secret gives it."""

    # Why the SDK's three attributes: name and id come from the properties
    def __init__(self, properties, value):
        self.properties, self.value = properties, value
        self.name, self.id = properties.name, properties.id


class KeyProperties(SecretProperties):
    """A key's facts."""

    # Why: a key's id is under /keys, and it has a size where a secret has a content type
    def __init__(self, **facts):
        super().__init__(**facts)
        self.id = f"{self.vault_url}/keys/{self.name}" + (f"/{self.version}" if self.version else "")


class KeyVaultKey:
    """A key without its material, as get_key gives it."""

    # Why `oct`: a stand-in has one secret and no public half
    def __init__(self, properties):
        self.properties = properties
        self.name, self.id = properties.name, properties.id
        self.key_type, self.key_operations = "oct", ["encrypt", "decrypt", "sign", "verify", "wrapKey", "unwrapKey"]
        self.key = None


class EncryptionAlgorithm(str, enum.Enum):
    """azure.keyvault.keys.crypto.EncryptionAlgorithm."""

    rsa_oaep = "RSA-OAEP"
    rsa_oaep_256 = "RSA-OAEP-256"
    rsa1_5 = "RSA1_5"
    a128_gcm = "A128GCM"
    a192_gcm = "A192GCM"
    a256_gcm = "A256GCM"
    a128_cbc = "A128CBC"
    a192_cbc = "A192CBC"
    a256_cbc = "A256CBC"
    a128_cbcpad = "A128CBCPAD"
    a192_cbcpad = "A192CBCPAD"
    a256_cbcpad = "A256CBCPAD"


class KeyWrapAlgorithm(str, enum.Enum):
    """azure.keyvault.keys.crypto.KeyWrapAlgorithm."""

    aes_128 = "A128KW"
    aes_192 = "A192KW"
    aes_256 = "A256KW"
    rsa_oaep = "RSA-OAEP"
    rsa_oaep_256 = "RSA-OAEP-256"
    rsa1_5 = "RSA1_5"


class SignatureAlgorithm(str, enum.Enum):
    """azure.keyvault.keys.crypto.SignatureAlgorithm."""

    ps256 = "PS256"
    ps384 = "PS384"
    ps512 = "PS512"
    rs256 = "RS256"
    rs384 = "RS384"
    rs512 = "RS512"
    es256 = "ES256"
    es384 = "ES384"
    es512 = "ES512"
    es256_k = "ES256K"
    hs256 = "HS256"
    hs384 = "HS384"
    hs512 = "HS512"


class _Result:
    """The crypto results: each has its fields as attributes, as the SDK's."""

    # Why keywords: every result has its own fields
    def __init__(self, **fields):
        self.__dict__.update(fields)


class EncryptResult(_Result):
    """ciphertext, key_id, algorithm."""


class DecryptResult(_Result):
    """plaintext, key_id, algorithm."""


class WrapResult(_Result):
    """encrypted_key, key_id, algorithm."""


class UnwrapResult(_Result):
    """key, key_id, algorithm."""


class SignResult(_Result):
    """signature, key_id, algorithm."""


class VerifyResult(_Result):
    """is_valid, key_id, algorithm."""


def _xor(data, secret):
    """Why a hash stream: hides the text without claiming to encrypt it."""
    pad = b"".join(hashlib.sha256(secret + i.to_bytes(4, "big")).digest() for i in range(len(data) // 32 + 1))
    return bytes(a ^ b for a, b in zip(data, pad))


def _bytes(value, what):
    """Why TypeError: the SDK takes bytes only, and a str passed here fails at work too."""
    if not isinstance(value, (bytes, bytearray)):
        raise TypeError(f"{what} must be bytes")
    return bytes(value)


def _bad(message):
    """The service's 400 for a request it cannot do."""
    return error(400, "BadParameter", message, HttpResponseError)


def build(world):
    """{name: object} of the Key Vault clients for this world."""
    find, parts, call = managed.road(world, "secrets", "secret", "secrets_manager", holders)
    # Why its own stream: random bytes must not shift the reader's random numbers
    rand = world.rand.stream("keyvault:random")
    datetime_cls = world.sandbox.facade_attr("datetime", "datetime")
    clock = world.clock

    # Why aware UTC: the SDK's dates are
    def date(sim_ms):
        return datetime_cls.fromtimestamp((clock.epoch_ms - clock.now_ms + sim_ms) / 1000, _dt.timezone.utc)

    def at(name, kind):
        found = find(name)
        if found is None:
            raise error(404, f"{kind}NotFound", f"A {kind.lower()} with (name/id) {name} was not found in this key "
                        "vault.", ResourceNotFoundError)
        return found[0]

    class _Client:
        """What the three clients share: the vault's address and refusals."""

        __slots__ = ("vault_url",)

        # Why any credential: none is checked here
        def __init__(self, vault_url, credential=None, **kwargs):
            if not vault_url:
                raise ValueError("vault_url must be the URL of an Azure Key Vault")
            self.vault_url = str(vault_url).strip(" /")

        def _refuse(self, method, where, args, kwargs):
            return HttpResponseError(f"{method} is a management operation and is not run from code: {where}")

        def close(self):
            """Nothing is connected."""

        def __enter__(self):
            return self

        def __exit__(self, *exc):
            return False

    class SecretClient(_Client):
        """azure.keyvault.secrets.SecretClient."""

        __slots__ = ()

        def _properties(self, name, version=None, **facts):
            return SecretProperties(name=name, version=version, vault_url=self.vault_url, **facts)

        @options("out_content_type")
        def get_secret(self, name, version=None, **kwargs):
            part = at(name, "Secret")
            reply = call(part, "get_secret_value", (name, version or None, "AWSCURRENT"))
            made = reply["CreatedDate"]
            return KeyVaultSecret(self._properties(name, reply["VersionId"], created_on=made, updated_on=made),
                                  reply["SecretString"])

        @options()
        def set_secret(self, name, value, *, enabled=None, tags=None, content_type=None, not_before=None,
                       expires_on=None, **kwargs):
            extra = [k for k, v in (("enabled=False", enabled is False), ("tags", tags), ("content_type", content_type),
                                    ("not_before", not_before), ("expires_on", expires_on)) if v]
            if extra:
                raise _bad(_KEEPS_VALUES.format(what=", ".join(extra)))
            if not isinstance(value, str) or not value:
                raise _bad("the value of a secret is a non-empty string")
            if find(name) is None:
                raise HttpResponseError(f"{name!r} is not declared: a secret cannot be created while the design runs; "
                                        + _FILE.format(part="<part>"))
            reply = call(at(name, "Secret"), "put_secret_value", (name, value))
            now = date(clock.now_ms)
            return KeyVaultSecret(self._properties(name, reply["VersionId"], created_on=now, updated_on=now), value)

        @options()
        def update_secret_properties(self, name, version=None, *, enabled=None, tags=None, content_type=None,
                                     not_before=None, expires_on=None, **kwargs):
            raise _bad(_KEEPS_VALUES.format(what="a secret's properties"))

        @options()
        def list_properties_of_secrets(self, **kwargs):
            def page(token):
                out = []
                for part in parts():
                    for facts in call(part, "get_list")["secrets"]:
                        out.append(self._properties(facts["Name"], created_on=facts["CreatedDate"],
                                                    updated_on=facts["LastChangedDate"]))
                return out, None

            return ItemPaged(page)

        @options()
        def list_properties_of_secret_versions(self, name, **kwargs):
            def page(token):
                facts = call(at(name, "Secret"), "get_describe", (name,))
                return [self._properties(name, vid, created_on=made, updated_on=made)
                        for vid, _, made in facts["versions"]], None

            return ItemPaged(page)

        @options()
        def begin_delete_secret(self, name, **kwargs):
            raise _bad("deleting a secret is not simulated: take it out of the part's file")

        @options()
        def get_deleted_secret(self, name, **kwargs):
            raise error(404, "SecretNotFound", f"there is no deleted secret {name!r}", ResourceNotFoundError)

        @options()
        def list_deleted_secrets(self, **kwargs):
            # Why empty and true: nothing can be deleted here
            return ItemPaged(lambda token: ([], None))

        @options()
        def purge_deleted_secret(self, name, **kwargs):
            raise error(404, "SecretNotFound", f"there is no deleted secret {name!r}", ResourceNotFoundError)

        @options()
        def begin_recover_deleted_secret(self, name, **kwargs):
            raise error(404, "SecretNotFound", f"there is no deleted secret {name!r}", ResourceNotFoundError)

    class KeyClient(_Client):
        """azure.keyvault.keys.KeyClient."""

        __slots__ = ()

        @options()
        def get_key(self, name, version=None, **kwargs):
            found = call(at(name, "Key"), "get_key", (name, version or None))
            return KeyVaultKey(KeyProperties(name=name, version=found["VersionId"], vault_url=self.vault_url))

        @options()
        def get_cryptography_client(self, key_name, *, key_version=None, **kwargs):
            key_id = f"{self.vault_url}/keys/{key_name}" + (f"/{key_version}" if key_version else "")
            return CryptographyClient(key_id)

        @options()
        def get_random_bytes(self, count, **kwargs):
            if type(count) is not int or not 1 <= count <= 128:
                raise _bad("count is a whole number from 1 to 128")
            return rand.getrandbits(count * 8).to_bytes(count, "big")

    class CryptographyClient(_Client):
        """azure.keyvault.keys.crypto.CryptographyClient: one key, given as a KeyVaultKey or its id."""

        __slots__ = ("key_id", "_name", "_version")

        # Why the id or the key: the SDK takes both, and the name inside says which key
        def __init__(self, key, credential=None, **kwargs):
            key_id = key.id if isinstance(key, KeyVaultKey) else str(key)
            vault, found, rest = key_id.partition("/keys/")
            if not found or not rest:
                raise ValueError("'key' must be a KeyVaultKey or the full identifier of a key")
            super().__init__(vault)
            self.key_id = key_id
            self._name, _, version = rest.partition("/")
            self._version = version or None

        def _material(self, version=None):
            return call(at(self._name, "Key"), "get_key", (self._name, version or self._version))

        def _sealed(self, algorithm, data):
            if str(algorithm.value if isinstance(algorithm, enum.Enum) else algorithm).startswith("RSA") \
                    and len(data) > _RSA_MAX:
                raise _bad(f"the data is too long for RSA (at most {_RSA_MAX} bytes); encrypt it with a data key and "
                           "wrap that key")
            key = self._material()
            head = f"{self._name}|{key['VersionId']}|{key['nonce']}".encode()
            secret = hashlib.sha256(key["material"].encode() + head).digest()
            body = _xor(data, secret)
            tag = hmac.new(secret, body, hashlib.sha256).digest()
            return _MAGIC + len(head).to_bytes(2, "big") + head + tag + body

        def _opened(self, blob):
            bad = _bad("the ciphertext does not belong to this key or was changed")
            blob = _bytes(blob, "ciphertext")
            start = len(_MAGIC) + 2
            end = start + int.from_bytes(blob[len(_MAGIC):start], "big")
            if not blob.startswith(_MAGIC):
                raise bad
            head = blob[start:end]
            fields = head.split(b"|")
            if len(fields) != 3 or fields[0] != self._name.encode():
                raise bad
            key = self._material(fields[1].decode())
            secret = hashlib.sha256(key["material"].encode() + head).digest()
            tag, body = blob[end:end + 32], blob[end + 32:]
            if not hmac.compare_digest(tag, hmac.new(secret, body, hashlib.sha256).digest()):
                raise bad
            return _xor(body, secret)

        @options()
        def encrypt(self, algorithm, plaintext, *, iv=None, additional_authenticated_data=None, **kwargs):
            sealed = self._sealed(algorithm, _bytes(plaintext, "plaintext"))
            return EncryptResult(key_id=self.key_id, algorithm=algorithm, ciphertext=sealed, iv=iv, tag=None, aad=None)

        @options()
        def decrypt(self, algorithm, ciphertext, *, iv=None, authentication_tag=None,
                    additional_authenticated_data=None, **kwargs):
            return DecryptResult(key_id=self.key_id, algorithm=algorithm, plaintext=self._opened(ciphertext))

        @options()
        def wrap_key(self, algorithm, key, **kwargs):
            return WrapResult(key_id=self.key_id, algorithm=algorithm,
                              encrypted_key=self._sealed(algorithm, _bytes(key, "key")))

        @options()
        def unwrap_key(self, algorithm, encrypted_key, **kwargs):
            return UnwrapResult(key_id=self.key_id, algorithm=algorithm, key=self._opened(encrypted_key))

        def _signature(self, algorithm, digest):
            name = str(algorithm.value if isinstance(algorithm, enum.Enum) else algorithm)
            size = {"256": 32, "384": 48, "512": 64, "56K": 32}.get(name[-3:])
            digest = _bytes(digest, "digest")
            if size is None or len(digest) != size:
                raise _bad(f"{name} signs a digest of {size} bytes; hash the message with hashlib first")
            key = self._material()
            return hmac.new(key["material"].encode(), name.encode() + digest, hashlib.sha512).digest()

        @options()
        def sign(self, algorithm, digest, **kwargs):
            return SignResult(key_id=self.key_id, algorithm=algorithm, signature=self._signature(algorithm, digest))

        @options()
        def verify(self, algorithm, digest, signature, **kwargs):
            good = hmac.compare_digest(self._signature(algorithm, digest), _bytes(signature, "signature"))
            return VerifyResult(key_id=self.key_id, algorithm=algorithm, is_valid=good)

        @options()
        def secure_wrap_key(self, algorithm, **kwargs):
            raise _bad("secure key release needs an attested enclave, which is not simulated")

        @options()
        def secure_unwrap_key(self, algorithm, encrypted_key, target_attestation_token, **kwargs):
            raise _bad("secure key release needs an attested enclave, which is not simulated")

        @options()
        def create_rsa_private_key(self, **kwargs):
            raise _bad("a stand-in has no real key pair to hand out")

        @options()
        def create_rsa_public_key(self, **kwargs):
            raise _bad("a stand-in has no real key pair to hand out")

    class CertificateClient(_Client):
        """azure.keyvault.certificates.CertificateClient: certificates are not simulated."""

        __slots__ = ()

        @options()
        def get_certificate(self, certificate_name, **kwargs):
            raise _bad("certificates are not simulated: keep the text as a secret and read it with SecretClient")

    where = _FILE.format(part="<part>") + " and set in the portal at work"
    management(SecretClient, "backup_secret restore_secret_backup", where)
    management(KeyClient, "create_key create_rsa_key create_ec_key create_oct_key create_external_key begin_delete_key "
               "get_deleted_key list_deleted_keys list_properties_of_keys list_properties_of_key_versions "
               "purge_deleted_key begin_recover_deleted_key update_key_properties backup_key restore_key_backup "
               "import_key release_key get_key_rotation_policy rotate_key update_key_rotation_policy "
               "get_key_attestation", where)
    management(CertificateClient, _CERT_MANAGEMENT, where)
    return {cls.__name__: cls for cls in (SecretClient, KeyClient, CryptographyClient, CertificateClient)}


PLAIN = (SecretProperties, KeyVaultSecret, KeyProperties, KeyVaultKey, EncryptionAlgorithm, KeyWrapAlgorithm,
         SignatureAlgorithm, EncryptResult, DecryptResult, WrapResult, UnwrapResult, SignResult, VerifyResult)
