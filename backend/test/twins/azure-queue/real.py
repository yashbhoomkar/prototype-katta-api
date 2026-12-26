# The real side: azure-storage-queue against Azurite on 127.0.0.1, with Azurite's published development key.
import time
from azure.core.exceptions import *
from azure.storage.queue import *

PRODUCT = "Azurite (mcr.microsoft.com/azure-storage/azurite) with azure-storage-queue 12.18"
CONN = ("DefaultEndpointsProtocol=http;AccountName=devstoreaccount1;AccountKey=Eby8vdM02xNOcqFlqUwJPLlmEtlCDXJ1OUzFT50uSRZ6IFsuFq2UVErCz4I6tq/K1SZFPTOtr/KBHBeksoGMGw==;"
        "QueueEndpoint=http://127.0.0.1:10001/devstoreaccount1;")


def setup(n, case):
    service = QueueServiceClient.from_connection_string(CONN)
    service.create_queue(f"jobs{n}")
    space = dict(globals())
    space["q"] = service.get_queue_client(f"jobs{n}")
    space["nowhere"] = service.get_queue_client(f"none{n}")
    return space
