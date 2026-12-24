"""`from katta.gcp import kms`: google-cloud-kms 3.19 as a stand-in over the secret store parts. A key is one entry
under `secrets:` of a part's file: the key id at the end of a resource name is that name, its sample value the key
material.

NOT CRYPTOGRAPHY. A ciphertext hides the text from a casual look and notices that it was changed; a signature and a MAC
are HMACs of the sample value. They behave as Cloud KMS does for a design (only this key opens its ciphertexts, changed
authenticated data or a changed message is refused, a rotated key still opens old data) and protect nothing. There are no
key pairs, so there is no public key and nothing to decrypt with one. One operation is one request to the store.
Signatures were read from the installed SDK (2026-12-24).
"""

import hashlib
import hmac
import json
import re

from ...parts import secrets_native  # noqa: F401  (adds get_key to the part)
from .. import common as shared
from . import common, errors, managed
from .secretmanager import holders

_WHERE = "keys are entries under secrets: in the secret store's file (.yaml)"
_KEY = re.compile(r"projects/[^/]+/locations/[^/]+/keyRings/[^/]+/cryptoKeys/([^/]+)(?:/cryptoKeyVersions/(\d+))?$")
# Why a fixed start: decrypt tells a ciphertext of this stand-in from any other bytes by it
_MAGIC = b"KATTA-KMS\x00"
# Why: the service's limits (64 KiB of plaintext for a symmetric key; 1024 random bytes)
_PLAINTEXT_MAX, _RANDOM_MIN, _RANDOM_MAX = 65536, 8, 1024
_NO_PAIRS = "a stand-in has no real key pairs: there is no public key and nothing to open with a private one"

EncryptResponse = managed.proto("EncryptResponse", "name ciphertext ciphertext_crc32c verified_plaintext_crc32c "
                                "verified_additional_authenticated_data_crc32c protection_level")
DecryptResponse = managed.proto("DecryptResponse", "plaintext plaintext_crc32c used_primary protection_level")
RawEncryptResponse = managed.proto("RawEncryptResponse", "ciphertext initialization_vector tag_length ciphertext_crc32c "
                                   "initialization_vector_crc32c verified_plaintext_crc32c "
                                   "verified_additional_authenticated_data_crc32c "
                                   "verified_initialization_vector_crc32c name protection_level")
RawDecryptResponse = managed.proto("RawDecryptResponse", "plaintext plaintext_crc32c protection_level "
                                   "verified_ciphertext_crc32c verified_additional_authenticated_data_crc32c "
                                   "verified_initialization_vector_crc32c")
MacSignResponse = managed.proto("MacSignResponse", "name mac mac_crc32c verified_data_crc32c protection_level")
MacVerifyResponse = managed.proto("MacVerifyResponse", "name success verified_data_crc32c verified_mac_crc32c "
                                  "verified_success_integrity protection_level")
AsymmetricSignResponse = managed.proto("AsymmetricSignResponse", "signature signature_crc32c verified_digest_crc32c "
                                       "name verified_data_crc32c protection_level")
GenerateRandomBytesResponse = managed.proto("GenerateRandomBytesResponse", "data data_crc32c")
Digest = managed.proto("Digest", "sha256 sha384 sha512 external_mu")
MESSAGES = (EncryptResponse, DecryptResponse, RawEncryptResponse, RawDecryptResponse, MacSignResponse,
            MacVerifyResponse, AsymmetricSignResponse, GenerateRandomBytesResponse, Digest)


def _stream(key, data):
    """Why a hash stream: hides the text without claiming to encrypt it."""
    pad = b"".join(hashlib.sha256(key + i.to_bytes(4, "big")).digest() for i in range(len(data) // 32 + 1))
    return bytes(a ^ b for a, b in zip(data, pad))


def _bytes(args, field, required=True):
    """A bytes field. Why TypeError: protobuf takes bytes only, and a str passed here fails at work too."""
    value = args.get(field)
    if value is None or value == b"":
        if required:
            raise errors.InvalidArgument(f"{field} is required")
        return b""
    if not isinstance(value, (bytes, bytearray)):
        raise TypeError(f"{field} must be bytes")
    return bytes(value)


def _verified(args, field, data):
    """True when the request sent the checksum of `field`. Why checked: Google refuses a request whose sum is wrong."""
    given = args.get(f"{field}_crc32c")
    given = getattr(given, "value", given)
    if given is None:
        return False
    if given != managed.crc32c(data):
        raise errors.InvalidArgument(f"the checksum in {field}_crc32c did not match the data in {field}")
    return True


def build(world):
    """{name: module} of `kms` and `kms_v1` for this world."""
    find, _, call = managed.road(world, "secrets", "key", "secrets_manager", holders)
    # Why its own stream: random bytes must not shift the reader's random numbers
    rand = world.rand.stream("kms:random")

    def parsed(args, versioned=None):
        """(key, version number or None, the resource name). `versioned`: whether the method takes a version's name."""
        name = str(managed.need(args, "name"))
        found = _KEY.match(name)
        if found is None or (versioned is not None and (found[2] is not None) != versioned):
            raise errors.InvalidArgument(f"Resource name [{name}] is not a CryptoKey"
                                         f"{'Version' if versioned else ''} name.")
        return found[1], None if found[2] is None else int(found[2]), name

    def material(key, shown, version=None):
        part = find(key)
        if part is None:
            raise errors.NotFound(f"CryptoKey {shown} not found.")
        return call(part, "get_key", (key, version))

    # Why one layout: encrypt, raw_encrypt and decrypt must agree on it
    def sealed(key, held, plaintext, aad):
        head = json.dumps([key, held["VersionId"], held["nonce"]], separators=(",", ":")).encode()
        secret = hashlib.sha256(held["material"].encode() + head).digest()
        body = _stream(secret, plaintext)
        tag = hmac.new(secret, body + aad, hashlib.sha256).digest()
        return _MAGIC + len(head).to_bytes(2, "big") + head + tag + body

    def opened(key, shown, blob, aad):
        bad = errors.InvalidArgument("Decryption failed: the ciphertext is invalid.")
        at = len(_MAGIC) + 2
        end = at + int.from_bytes(blob[len(_MAGIC):at], "big")
        try:
            name, version, _ = json.loads(blob[at:end]) if blob.startswith(_MAGIC) else (None, None, None)
        except (ValueError, TypeError):
            raise bad from None
        if name != key:
            raise bad
        held = material(key, shown, version)
        secret = hashlib.sha256(held["material"].encode() + blob[at:end]).digest()
        tag, body = blob[end:end + 32], blob[end + 32:]
        if not hmac.compare_digest(tag, hmac.new(secret, body + aad, hashlib.sha256).digest()):
            raise bad
        return _stream(secret, body), held

    def encrypt(self, args):
        key, _, name = parsed(args)
        plaintext, aad = _bytes(args, "plaintext"), _bytes(args, "additional_authenticated_data", required=False)
        if len(plaintext) > _PLAINTEXT_MAX:
            raise errors.InvalidArgument(f"plaintext is longer than {_PLAINTEXT_MAX} bytes")
        checks = _verified(args, "plaintext", plaintext), _verified(args, "additional_authenticated_data", aad)
        held = material(key, name)
        blob = sealed(key, held, plaintext, aad)
        return EncryptResponse(name=f"{name.split('/cryptoKeyVersions/')[0]}/cryptoKeyVersions/{held['Number']}",
                               ciphertext=blob, ciphertext_crc32c=managed.crc32c(blob),
                               verified_plaintext_crc32c=checks[0],
                               verified_additional_authenticated_data_crc32c=checks[1])

    def decrypt(self, args):
        key, _, name = parsed(args, versioned=False)
        blob, aad = _bytes(args, "ciphertext"), _bytes(args, "additional_authenticated_data", required=False)
        _verified(args, "ciphertext", blob)
        _verified(args, "additional_authenticated_data", aad)
        plaintext, held = opened(key, name, blob, aad)
        return DecryptResponse(plaintext=plaintext, plaintext_crc32c=managed.crc32c(plaintext),
                               used_primary=held["Primary"])

    def raw_encrypt(self, args):
        key, number, name = parsed(args, versioned=True)
        plaintext, aad = _bytes(args, "plaintext"), _bytes(args, "additional_authenticated_data", required=False)
        checks = _verified(args, "plaintext", plaintext), _verified(args, "additional_authenticated_data", aad)
        held = material(key, name, number)
        given = _bytes(args, "initialization_vector", required=False)
        _verified(args, "initialization_vector", given)
        vector = given or hashlib.sha256(f"{key}:{held['nonce']}".encode()).digest()[:12]
        blob = sealed(key, held, plaintext, aad + vector)
        return RawEncryptResponse(name=name, ciphertext=blob, initialization_vector=vector, tag_length=16,
                                  ciphertext_crc32c=managed.crc32c(blob),
                                  initialization_vector_crc32c=managed.crc32c(vector),
                                  verified_plaintext_crc32c=checks[0],
                                  verified_additional_authenticated_data_crc32c=checks[1])

    def raw_decrypt(self, args):
        key, _, name = parsed(args, versioned=True)
        blob, aad = _bytes(args, "ciphertext"), _bytes(args, "additional_authenticated_data", required=False)
        vector = _bytes(args, "initialization_vector")
        plaintext, _ = opened(key, name, blob, aad + vector)
        return RawDecryptResponse(plaintext=plaintext, plaintext_crc32c=managed.crc32c(plaintext))

    def mac_of(held, data):
        return hmac.new(held["material"].encode(), data, hashlib.sha256).digest()

    def mac_sign(self, args):
        key, number, name = parsed(args, versioned=True)
        data = _bytes(args, "data")
        checked = _verified(args, "data", data)
        mac = mac_of(material(key, name, number), data)
        return MacSignResponse(name=name, mac=mac, mac_crc32c=managed.crc32c(mac), verified_data_crc32c=checked)

    def mac_verify(self, args):
        key, number, name = parsed(args, versioned=True)
        data, mac = _bytes(args, "data"), _bytes(args, "mac")
        checks = _verified(args, "data", data), _verified(args, "mac", mac)
        right = hmac.compare_digest(mac, mac_of(material(key, name, number), data))
        return MacVerifyResponse(name=name, success=right, verified_data_crc32c=checks[0],
                                 verified_mac_crc32c=checks[1], verified_success_integrity=right)

    def asymmetric_sign(self, args):
        key, number, name = parsed(args, versioned=True)
        digest = args.get("digest")
        if digest is not None:
            digest = digest if isinstance(digest, Digest) else Digest(digest)
            message = digest.sha256 or digest.sha384 or digest.sha512
        else:
            message = _bytes(args, "data")
        if not message:
            raise errors.InvalidArgument("digest or data is required")
        signature = mac_of(material(key, name, number), message)
        return AsymmetricSignResponse(name=name, signature=signature, signature_crc32c=managed.crc32c(signature),
                                      verified_digest_crc32c=args.get("digest_crc32c") is not None,
                                      verified_data_crc32c=args.get("data_crc32c") is not None)

    # Why no part call: nothing is stored and no key is used
    def random_bytes(self, args):
        length = args.get("length_bytes") or 0
        if not _RANDOM_MIN <= length <= _RANDOM_MAX:
            raise errors.InvalidArgument(f"length_bytes must be from {_RANDOM_MIN} to {_RANDOM_MAX}")
        data = bytes(rand.randrange(256) for _ in range(length))
        return GenerateRandomBytesResponse(data=data, data_crc32c=managed.crc32c(data))

    def no_pairs(self, args):
        raise errors.FailedPrecondition(_NO_PAIRS)

    class KeyManagementServiceClient(managed.Client):
        """kms.KeyManagementServiceClient (a stand-in: not cryptography)."""

        __slots__ = ()

        key_ring_path = staticmethod(
            lambda project, location, key_ring: f"projects/{project}/locations/{location}/keyRings/{key_ring}")
        crypto_key_path = staticmethod(lambda project, location, key_ring, crypto_key:
                                       f"projects/{project}/locations/{location}/keyRings/{key_ring}"
                                       f"/cryptoKeys/{crypto_key}")
        crypto_key_version_path = staticmethod(lambda project, location, key_ring, crypto_key, crypto_key_version:
                                               f"projects/{project}/locations/{location}/keyRings/{key_ring}"
                                               f"/cryptoKeys/{crypto_key}/cryptoKeyVersions/{crypto_key_version}")

    managed.methods(KeyManagementServiceClient, {
        "encrypt": ("name plaintext ~additional_authenticated_data ~plaintext_crc32c ~additional_authenticated_data_crc32c", encrypt),
        "decrypt": ("name ciphertext ~additional_authenticated_data ~ciphertext_crc32c ~additional_authenticated_data_crc32c", decrypt),
        "raw_encrypt": ("~name ~plaintext ~additional_authenticated_data ~plaintext_crc32c ~additional_authenticated_data_crc32c ~initialization_vector ~initialization_vector_crc32c",
                        raw_encrypt),
        "raw_decrypt": ("~name ~ciphertext ~additional_authenticated_data ~initialization_vector ~tag_length ~ciphertext_crc32c ~additional_authenticated_data_crc32c ~initialization_vector_crc32c",
                        raw_decrypt),
        "mac_sign": ("name data ~data_crc32c", mac_sign),
        "mac_verify": ("name data ~data_crc32c mac ~mac_crc32c", mac_verify),
        "asymmetric_sign": ("name digest ~digest_crc32c ~data ~data_crc32c", asymmetric_sign),
        "generate_random_bytes": ("location length_bytes protection_level", random_bytes),
        "asymmetric_decrypt": ("name ciphertext ~ciphertext_crc32c", no_pairs),
        "decapsulate": ("~name ~ciphertext ~ciphertext_crc32c", no_pairs),
        "get_public_key": ("name ~public_key_format", no_pairs)})
    listed = ("create_crypto_key create_crypto_key_version create_import_job create_key_ring delete_crypto_key "
              "delete_crypto_key_version destroy_crypto_key_version export_trusted_key_wrapped_crypto_key_version "
              "get_crypto_key get_crypto_key_version get_iam_policy get_import_job get_key_ring get_location "
              "get_operation get_retired_resource import_crypto_key_version "
              "import_trusted_key_wrapped_crypto_key_version list_crypto_key_versions list_crypto_keys "
              "list_import_jobs list_key_rings list_locations list_retired_resources restore_crypto_key_version "
              "set_iam_policy test_iam_permissions update_crypto_key update_crypto_key_primary_version "
              "update_crypto_key_version")
    shared.management(KeyManagementServiceClient, listed, _WHERE)
    names = {cls.__name__: cls for cls in (KeyManagementServiceClient, *MESSAGES)}
    return {module: common.namespace(module, names) for module in ("kms", "kms_v1")}
