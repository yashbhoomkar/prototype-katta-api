# Our side of the same names.
import time
from katta.azure import CosmosClient, PartitionKey, exceptions, MatchConditions
db = CosmosClient("https://katta.documents.azure.com:443/", "key").get_database_client("twin")
c = db.get_container_client("orders")
nowhere = db.get_container_client("none")
