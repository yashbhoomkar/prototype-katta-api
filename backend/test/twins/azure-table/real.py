# The real side: azure-data-tables against Azurite on 127.0.0.1, with Azurite's published development key.
from azure.core import MatchConditions
from azure.core.exceptions import *
from azure.data.tables import *

PRODUCT = "Azurite (mcr.microsoft.com/azure-storage/azurite) with azure-data-tables 12.7"
CONN = ("DefaultEndpointsProtocol=http;AccountName=devstoreaccount1;AccountKey=Eby8vdM02xNOcqFlqUwJPLlmEtlCDXJ1OUzFT50uSRZ6IFsuFq2UVErCz4I6tq/K1SZFPTOtr/KBHBeksoGMGw==;"
        "TableEndpoint=http://127.0.0.1:10002/devstoreaccount1;")


def setup(n, case):
    service = TableServiceClient.from_connection_string(CONN)
    service.create_table(f"people{n}")
    space = dict(globals())
    space.update(svc=service, t=service.get_table_client(f"people{n}"), nowhere=service.get_table_client(f"none{n}"))
    return space
