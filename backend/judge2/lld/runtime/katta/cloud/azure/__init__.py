"""`from katta.azure import ...`: every name the reader can import, bound to one world.

Why one build function: a client needs the world's road to its parts, everything else is the same object everywhere.
The list of names is also in sandbox/rules.py (CLOUD_MODULES), for the check before anything runs; a test compares.
"""

from . import blob, common, errors, table

# Why listed: errors.py also holds the translation, which is not the reader's
_ERRORS = (errors.AzureError, errors.HttpResponseError, errors.ResourceExistsError, errors.ResourceNotFoundError,
           errors.ResourceModifiedError, errors.ResourceNotModifiedError, errors.ClientAuthenticationError,
           errors.ServiceRequestError, errors.ServiceResponseError, errors.ServiceRequestTimeoutError,
           errors.ServiceResponseTimeoutError)
# Why named here: the coverage test holds every operation of these services' lists (cloud/ops/azure.json) to the
# classes below; a service is added when its library is done
FINISHED = ("azure.blob-storage", "azure.table-storage")
_COMMON = (common.MatchConditions, common.DefaultAzureCredential, common.AzureNamedKeyCredential,
           common.AzureSasCredential)


def build(world):
    """{name: object} of `katta.azure` for this world."""
    names = {cls.__name__: cls for cls in (*_ERRORS, *_COMMON)}
    names.update((obj.__name__, obj) for obj in (*blob.PLAIN, *table.PLAIN))
    # Why the world's own stream: a lease id must be the same in every run of one seed
    new_id = world.rand.uuid4
    names.update(blob.build(*common.gateway(world, "azure", "object-storage", "buckets", "container", "blob"),
                            new_id, common.DefaultAzureCredential))
    new_datetime = world.sandbox.facade_attr("datetime", "datetime")
    names.update(table.build(*common.gateway(world, "azure", "key-value-store", "tables", "table", "kv"),
                             new_datetime))
    return names
