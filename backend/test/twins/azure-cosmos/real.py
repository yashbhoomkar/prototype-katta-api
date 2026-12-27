# The real side: azure-cosmos against the Cosmos DB emulator on 127.0.0.1, with the emulator's published key.
import time
from azure.core import MatchConditions
from azure.cosmos import CosmosClient, PartitionKey, exceptions

PRODUCT = "Azure Cosmos DB emulator (vnext-preview) with azure-cosmos 4.17"
KEY = "C2y6yDjf5/R+ob0N8A7Cgv30VRDJIWEHLM+4QDU5DE2nQ9nDuVTqobD4b8mGGyPMbIZnqyMsEcaGQy67XIw/Jw=="


def setup(n, case):
    client = CosmosClient("http://127.0.0.1:18081", credential=KEY)
    db = client.create_database_if_not_exists("twin")
    c = db.create_container(f"orders{n}", PartitionKey(path="/userId"), unique_key_policy={"uniqueKeys": [{"paths": ["/code"]}]})
    space = dict(globals())
    space.update(c=c, nowhere=db.get_container_client(f"none{n}"))
    return space
