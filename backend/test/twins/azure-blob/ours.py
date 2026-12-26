# Our side of the same names.
import time
from katta.azure import (BlobServiceClient, BlobClient, BlobBlock, BlobLeaseClient, ContentSettings, MatchConditions,
    ResourceNotFoundError, ResourceExistsError, ResourceModifiedError, ResourceNotModifiedError, HttpResponseError)
svc = BlobServiceClient("https://katta.blob.core.windows.net")
c = svc.get_container_client("images")
b = c.get_blob_client("a/b.txt")
other = c.get_blob_client("other")
nowhere = svc.get_blob_client("none", "x")
