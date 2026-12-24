"""boto3's `secretsmanager` client over the secret store parts: the secrets are those of a part's file.

GetSecretValue, PutSecretValue and RotateSecret are the calls `secrets_manager("name")` makes, so state, cost and time
are the same through both; batches, listings and idempotent puts are in parts/secrets_native.py. Behaviour follows the
AWS Secrets Manager API Reference (docs.aws.amazon.com/secretsmanager/latest/apireference/), read 2026-12-24.
"""

import string

from ...parts import secrets_native  # noqa: F401  (adds what only boto3 calls to the part)
from . import managed

_ARN = f"arn:aws:secretsmanager:{managed.ACCOUNT}:secret:"
# Why: a real ARN ends in a dash and six random characters; one fixed ending makes it easy to take off again
_SUFFIX = "-AbCdEf"
_DECLARED = ("secrets are declared in the secret store's file (.yaml); the simulated store creates and deletes none "
             "while the design runs")


def secret_name(secret_id):
    """The name inside a SecretId, which may be the name or the ARN."""
    if secret_id.startswith("arn:") and ":secret:" in secret_id:
        name = secret_id.split(":secret:", 1)[1]
        return name[:-len(_SUFFIX)] if name.endswith(_SUFFIX) else name
    return secret_id


def holders(parts, name):
    """The secret store parts that hold a secret of this name."""
    return [(pname, name) for pname, part in parts if name in part._secrets]


def service(world):
    """The Secrets Manager service of one world."""
    find, parts, call = managed.road(world, "secrets", "secret", "secrets_manager", holders)
    # Why its own generator: a password must not shift the reader's random numbers from run to run
    rand = world.rand.stream("secretsmanager:passwords")

    def at(params, op):
        name = secret_name(params["SecretId"])
        found = find(name)
        if found is None:
            raise managed.error("ResourceNotFoundException", "Secrets Manager can't find the specified secret.", op)
        return found[0], name

    def arn(reply):
        return {"ARN": _ARN + reply["Name"] + _SUFFIX, **reply}

    def get_secret_value(client, params):
        part, name = at(params, "GetSecretValue")
        return arn(call(part, "get_secret_value",
                        (name, params.get("VersionId"), params.get("VersionStage") or "AWSCURRENT")))

    def put_secret_value(client, params):
        if "SecretBinary" in params:
            raise managed.error("InvalidParameterException", "this simulation keeps text secrets only: send "
                                "SecretString", "PutSecretValue")
        if params.get("VersionStages") not in (None, ["AWSCURRENT"]) or "RotationToken" in params:
            raise managed.error("InvalidParameterException", "custom staging labels are not simulated: a new version "
                                "becomes AWSCURRENT and the one before AWSPREVIOUS", "PutSecretValue")
        if not params.get("SecretString"):
            raise managed.error("InvalidRequestException", "You must provide either SecretString or SecretBinary.",
                                "PutSecretValue")
        part, name = at(params, "PutSecretValue")
        token = params.get("ClientRequestToken")
        reply = call(part, "put_secret_value", (name, params["SecretString"])) if token is None else \
            call(part, "put_token", (name, params["SecretString"], token))
        return arn(reply)

    def update_secret(client, params):
        if set(params) - {"SecretId", "SecretString", "ClientRequestToken"}:
            raise managed.error("InvalidRequestException", f"only the value can change while the design runs: "
                                f"{_DECLARED}", "UpdateSecret")
        reply = put_secret_value(client, params)
        del reply["VersionStages"]
        return reply

    def rotate_secret(client, params):
        if set(params) - {"SecretId", "ClientRequestToken", "RotateImmediately"}:
            raise managed.error("InvalidRequestException", "a rotation function and schedule are not simulated: "
                                "rotate_secret makes a new version at once", "RotateSecret")
        part, name = at(params, "RotateSecret")
        return arn(call(part, "rotate_secret", (name,)))

    def described(facts):
        return {"ARN": _ARN + facts["Name"] + _SUFFIX, "Name": facts["Name"], "CreatedDate": facts["CreatedDate"],
                "LastChangedDate": facts["LastChangedDate"]}

    def describe_secret(client, params):
        part, name = at(params, "DescribeSecret")
        facts = call(part, "get_describe", (name,))
        return {**described(facts), "RotationEnabled": False,
                "VersionIdsToStages": {vid: stages for vid, stages, _ in facts["versions"] if stages}}

    def list_secrets(client, params):
        if params.get("Filters"):
            names = [v for f in params["Filters"] if f.get("Key") == "name" for v in f.get("Values", [])]
            if len(names) == 0 or len(names) != sum(len(f.get("Values", [])) for f in params["Filters"]):
                raise managed.error("InvalidParameterException", "only the name filter is simulated", "ListSecrets")
        else:
            names = None
        rows = []
        for part in parts():
            for facts in call(part, "get_list")["secrets"]:
                if names is None or facts["Name"].startswith(tuple(names)):
                    rows.append({**described(facts), "SecretVersionsToStages":
                                 {vid: stages for vid, stages, _ in facts["versions"] if stages}})
        rows.sort(key=lambda r: r["Name"], reverse=params.get("SortOrder") == "desc")
        start, most = int(params.get("NextToken") or 0), params.get("MaxResults") or 100
        out = {"SecretList": rows[start:start + most]}
        if start + most < len(rows):
            out["NextToken"] = str(start + most)
        return out

    def list_secret_version_ids(client, params):
        part, name = at(params, "ListSecretVersionIds")
        facts = call(part, "get_describe", (name,))
        return {"ARN": _ARN + name + _SUFFIX, "Name": name,
                "Versions": [{"VersionId": vid, "VersionStages": stages, "CreatedDate": made}
                             for vid, stages, made in facts["versions"]
                             if stages or params.get("IncludeDeprecated")]}

    def batch_get_secret_value(client, params):
        ids = params.get("SecretIdList")
        if not ids or params.get("Filters"):
            raise managed.error("InvalidParameterException", "give SecretIdList; filters are not simulated",
                                "BatchGetSecretValue")
        asked, errors = {}, []
        for secret_id in ids:
            name = secret_name(secret_id)
            found = find(name)
            if found is None:
                errors.append({"SecretId": secret_id, "ErrorCode": "ResourceNotFoundException",
                               "Message": "Secrets Manager can't find the specified secret."})
            else:
                asked.setdefault(found[0], []).append(name)
        values = []
        # Why one call per store: a batch is one request, however many secrets it names
        for part, names in asked.items():
            values += [arn(one) for one in call(part, "get_batch", (names,))["found"]]
        return {"SecretValues": values, "Errors": errors}

    # Why no part call: the password is made from the request alone and nothing is stored
    def get_random_password(client, params):
        excluded = set(params.get("ExcludeCharacters") or "")
        groups = [g for flag, g in (("ExcludeLowercase", string.ascii_lowercase),
                                    ("ExcludeUppercase", string.ascii_uppercase), ("ExcludeNumbers", string.digits),
                                    ("ExcludePunctuation", string.punctuation)) if not params.get(flag)]
        if params.get("IncludeSpace"):
            groups.append(" ")
        groups = [g for g in ("".join(c for c in g if c not in excluded) for g in groups) if g]
        length = params.get("PasswordLength") or 32
        if not groups or length > 4096:
            raise managed.error("InvalidParameterException", "the password needs a character type left and at most "
                                "4096 characters", "GetRandomPassword")
        picked = [rand.choice(g) for g in groups] if params.get("RequireEachIncludedType", True) else []
        picked = picked[:length]
        picked += [rand.choice("".join(groups)) for _ in range(length - len(picked))]
        rand.shuffle(picked)
        return {"RandomPassword": "".join(picked)}

    handlers = {"get_secret_value": get_secret_value, "put_secret_value": put_secret_value,
                "update_secret": update_secret, "rotate_secret": rotate_secret, "describe_secret": describe_secret,
                "list_secrets": list_secrets, "list_secret_version_ids": list_secret_version_ids,
                "batch_get_secret_value": batch_get_secret_value, "get_random_password": get_random_password}
    return managed.service("secretsmanager", handlers, "in the secret store's file (.yaml)", why=_DECLARED,
                           special={"cancel_rotate_secret": "a rotation is done at once, so none is ever pending",
                                    "update_secret_version_stage": "custom staging labels are not simulated"})
