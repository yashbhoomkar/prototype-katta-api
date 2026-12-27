# Our side of the same names.
import time
from katta.azure import (EventData, EventDataBatch, EventHubProducerClient, EventHubConsumerClient,
    BlobCheckpointStore, EventHubError, ConnectError)
CONN = "Endpoint=sb://katta.servicebus.windows.net/;SharedAccessKeyName=k;SharedAccessKey=v"
HUB = "hub"
NOHUB = "none"
def store():
    return BlobCheckpointStore.from_connection_string("x", "checkpoints")
