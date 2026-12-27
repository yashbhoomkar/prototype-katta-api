# The real side: azure-storage-blob against Azurite on 127.0.0.1, with Azurite's published development key.
import time
from azure.core import MatchConditions
from azure.core.exceptions import *
from azure.storage.blob import *

PRODUCT = "Azurite (mcr.microsoft.com/azure-storage/azurite) with azure-storage-blob 12.31"
CONN = ("DefaultEndpointsProtocol=http;AccountName=devstoreaccount1;AccountKey=Eby8vdM02xNOcqFlqUwJPLlmEtlCDXJ1OUzFT50uSRZ6IFsuFq2UVErCz4I6tq/K1SZFPTOtr/KBHBeksoGMGw==;"
        "BlobEndpoint=http://127.0.0.1:10000/devstoreaccount1;")


def setup(n, case):
    service = BlobServiceClient.from_connection_string(CONN)
    service.create_container(f"images{n}")
    space = dict(globals())
    c = service.get_container_client(f"images{n}")
    space.update(svc=service, c=c, b=c.get_blob_client("a/b.txt"), other=c.get_blob_client("other"),
                 nowhere=service.get_blob_client(f"none{n}", "x"))
    return space
