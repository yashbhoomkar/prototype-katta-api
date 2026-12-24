"""boto3's `kms` client as a stand-in over the secret store parts. A key is one entry under `secrets:` of a part's file:
`KeyId` is that name, `alias/<name>` or the ARN made of it, and its sample value is the key material.

NOT CRYPTOGRAPHY. A ciphertext here hides the text from a casual look and notices that it was changed; a signature and a
MAC are HMACs of the sample value. They behave as KMS does for a design (only this key opens its ciphertexts, a wrong
context or a changed message is refused, a rotated key still opens old data), and protect nothing.

One operation is one request to the store (`get_key`, counted as a read). Behaviour follows the AWS KMS API Reference
(docs.aws.amazon.com/kms/latest/APIReference/), read 2026-12-24.
"""

import hashlib
import hmac
import json

from . import managed, secretsmanager

_ARN = f"arn:aws:kms:{managed.ACCOUNT}:"
# Why a fixed start: Decrypt tells a ciphertext of this stand-in from any other bytes by it
_MAGIC = b"KATTA-KMS\x00"
# Why: the service's limits (Encrypt: 4096 bytes of plaintext; GenerateRandom: 1024 bytes)
_PLAINTEXT_MAX, _RANDOM_MAX = 4096, 1024
_NO_PAIRS = "a stand-in has no real key pairs: there is no public key to hand out"


def key_name(key_id):
    """The name inside a KeyId: the name, `alias/name`, or the ARN of either."""
    if key_id.startswith("arn:"):
        key_id = key_id.split(":", 5)[-1]
    for prefix in ("alias/", "key/"):
        if key_id.startswith(prefix):
            return key_id[len(prefix):]
    return key_id


def _bytes(value):
    if isinstance(value, str):
        return value.encode("utf-8")
    return bytes(value.read() if hasattr(value, "read") else value)


def _stream(key, length):
    out = b""
    for i in range(length // 32 + 1):
        out += hashlib.sha256(key + i.to_bytes(4, "big")).digest()
    return out[:length]


def _xor(data, key):
    return bytes(a ^ b for a, b in zip(data, _stream(key, len(data))))


def service(world):
    """The KMS service of one world."""
    # Why one stream per world, its own: two clients must not draw the same bytes, and the reader's random numbers
    # must not shift
    rand = world.rand.stream("kms:random")
    find, _, call = managed.road(world, "secrets", "key", "secrets_manager", secretsmanager.holders,
                                 code="NotFoundException")

    def material(name, op, version=None):
        found = find(name)
        if found is None:
            raise managed.error("NotFoundException", f"Alias or key '{name}' is not found.", op)
        return call(found[0], "get_key", (name, version))

    def sealed(name, plaintext, context, op):
        key = material(name, op)
        head = json.dumps([name, key["VersionId"], key["nonce"]], separators=(",", ":")).encode()
        secret = hashlib.sha256(key["material"].encode() + head).digest()
        body = _xor(plaintext, secret)
        tag = hmac.new(secret, body + json.dumps(context, sort_keys=True).encode(), hashlib.sha256).digest()
        return _MAGIC + len(head).to_bytes(2, "big") + head + tag + body

    def opened(blob, context, key_id, op):
        blob = _bytes(blob)
        bad = managed.error("InvalidCiphertextException", "the ciphertext, the encryption context or the key does not "
                            "match", op)
        if not blob.startswith(_MAGIC):
            raise bad
        at = len(_MAGIC) + 2
        end = at + int.from_bytes(blob[len(_MAGIC):at], "big")
        try:
            head = blob[at:end]
            name, version, _ = json.loads(head)
        except ValueError:
            raise bad from None
        if key_id is not None and key_name(key_id) != name:
            raise managed.error("IncorrectKeyException", "The key ID in the request does not identify a CMK that can "
                                "perform this operation.", op)
        key = material(name, op, version)
        secret = hashlib.sha256(key["material"].encode() + head).digest()
        tag, body = blob[end:end + 32], blob[end + 32:]
        want = hmac.new(secret, body + json.dumps(context, sort_keys=True).encode(), hashlib.sha256).digest()
        if not hmac.compare_digest(tag, want):
            raise bad
        return name, _xor(body, secret)

    def limited(value, op, what):
        data = _bytes(value)
        if not 1 <= len(data) <= _PLAINTEXT_MAX:
            raise managed.error("ValidationException", f"{what} is 1 to {_PLAINTEXT_MAX} bytes", op)
        return data

    def arn(name):
        return f"{_ARN}key/{name}"

    def encrypt(client, params):
        name = key_name(params["KeyId"])
        blob = sealed(name, limited(params["Plaintext"], "Encrypt", "Plaintext"), params.get("EncryptionContext") or {},
                      "Encrypt")
        return {"CiphertextBlob": blob, "KeyId": arn(name),
                "EncryptionAlgorithm": params.get("EncryptionAlgorithm") or "SYMMETRIC_DEFAULT"}

    def decrypt(client, params):
        name, plaintext = opened(params["CiphertextBlob"], params.get("EncryptionContext") or {}, params.get("KeyId"),
                                 "Decrypt")
        return {"KeyId": arn(name), "Plaintext": plaintext,
                "EncryptionAlgorithm": params.get("EncryptionAlgorithm") or "SYMMETRIC_DEFAULT"}

    def re_encrypt(client, params):
        source, plaintext = opened(params["CiphertextBlob"], params.get("SourceEncryptionContext") or {},
                                   params.get("SourceKeyId"), "ReEncrypt")
        name = key_name(params["DestinationKeyId"])
        return {"CiphertextBlob": sealed(name, plaintext, params.get("DestinationEncryptionContext") or {}, "ReEncrypt"),
                "SourceKeyId": arn(source), "KeyId": arn(name),
                "SourceEncryptionAlgorithm": "SYMMETRIC_DEFAULT", "DestinationEncryptionAlgorithm": "SYMMETRIC_DEFAULT"}

    def data_key(params, op):
        spec, size = params.get("KeySpec"), params.get("NumberOfBytes")
        if (spec is None) == (size is None) or spec not in (None, "AES_256", "AES_128") or (size or 1) > 1024:
            raise managed.error("ValidationException", "give one of KeySpec (AES_256 or AES_128) or NumberOfBytes "
                                "(at most 1024)", op)
        length = size or (32 if spec == "AES_256" else 16)
        name = key_name(params["KeyId"])
        key = material(name, op)
        # Why from the request's number: each data key differs and a run repeats exactly
        plaintext = _stream(f"{key['material']}:{key['nonce']}:data".encode(), length)
        head = json.dumps([name, key["VersionId"], key["nonce"]], separators=(",", ":")).encode()
        secret = hashlib.sha256(key["material"].encode() + head).digest()
        body = _xor(plaintext, secret)
        context = json.dumps(params.get("EncryptionContext") or {}, sort_keys=True).encode()
        tag = hmac.new(secret, body + context, hashlib.sha256).digest()
        return {"CiphertextBlob": _MAGIC + len(head).to_bytes(2, "big") + head + tag + body,
                "Plaintext": plaintext, "KeyId": arn(name)}

    def generate_data_key(client, params):
        return data_key(params, "GenerateDataKey")

    def generate_data_key_without_plaintext(client, params):
        reply = data_key(params, "GenerateDataKeyWithoutPlaintext")
        del reply["Plaintext"]
        return reply

    # Why the version's length first: a version is any text (a put's ClientRequestToken names one, dashes and dots
    # included) and the digest may hold any byte, so no separator would do
    def versioned(version, digest):
        text = version.encode()
        return len(text).to_bytes(2, "big") + text + digest

    def checked(params, op, field, algorithm, wrong):
        """The key name, when `params[field]` is the message's digest under the version written in it."""
        data = _bytes(params[field])
        end = 2 + int.from_bytes(data[:2], "big")
        # Why 32: the digest is sha256's; other lengths are not one of ours
        if len(data) != end + 32 or end == 2:
            raise wrong
        name, _, want = mac(params, op, params[algorithm], data[2:end].decode("utf-8", "replace"))
        if not hmac.compare_digest(data[end:], want):
            raise wrong
        return name

    def mac(params, op, algorithm, version=None):
        """(key name, key version, HMAC of the message under the key)."""
        name = key_name(params["KeyId"])
        message = limited(params["Message"], op, "Message")
        # Why the key's own version: a signature made before a rotation still verifies
        key = material(name, op, version)
        digest = hmac.new(key["material"].encode(), algorithm.encode() + message, hashlib.sha256).digest()
        return name, key["VersionId"], digest

    def sign(client, params):
        name, version, digest = mac(params, "Sign", params["SigningAlgorithm"])
        return {"KeyId": arn(name), "Signature": versioned(version, digest),
                "SigningAlgorithm": params["SigningAlgorithm"]}

    def verify(client, params):
        wrong = managed.error("KMSInvalidSignatureException", "the signature does not match the message", "Verify")
        name = checked(params, "Verify", "Signature", "SigningAlgorithm", wrong)
        return {"KeyId": arn(name), "SignatureValid": True, "SigningAlgorithm": params["SigningAlgorithm"]}

    def generate_mac(client, params):
        name, version, digest = mac(params, "GenerateMac", params["MacAlgorithm"])
        return {"Mac": versioned(version, digest), "MacAlgorithm": params["MacAlgorithm"], "KeyId": arn(name)}

    def verify_mac(client, params):
        wrong = managed.error("KMSInvalidMacException", "the MAC does not match the message", "VerifyMac")
        name = checked(params, "VerifyMac", "Mac", "MacAlgorithm", wrong)
        return {"KeyId": arn(name), "MacValid": True, "MacAlgorithm": params["MacAlgorithm"]}

    def describe_key(client, params):
        name = key_name(params["KeyId"])
        material(name, "DescribeKey")
        return {"KeyMetadata": {"KeyId": name, "Arn": arn(name), "Enabled": True, "KeyState": "Enabled",
                                "KeyUsage": "ENCRYPT_DECRYPT", "KeySpec": "SYMMETRIC_DEFAULT"}}

    handlers = {"encrypt": encrypt, "decrypt": decrypt, "re_encrypt": re_encrypt,
                "generate_data_key": generate_data_key,
                "generate_data_key_without_plaintext": generate_data_key_without_plaintext, "sign": sign,
                "verify": verify, "generate_mac": generate_mac, "verify_mac": verify_mac,
                "describe_key": describe_key}
    def generate_random(client, params):
        size = params.get("NumberOfBytes")
        if not size or size > _RANDOM_MAX:
            raise managed.error("ValidationException", f"NumberOfBytes is 1 to {_RANDOM_MAX}", "GenerateRandom")
        return {"Plaintext": rand.getrandbits(size * 8).to_bytes(size, "big")}

    handlers["generate_random"] = generate_random
    return managed.service("kms", handlers, "in the secret store's file (.yaml)", why=_NO_PAIRS)
