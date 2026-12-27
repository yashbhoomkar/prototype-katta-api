# The real side: azure-eventhub against the Event Hubs emulator on 127.0.0.1 (checkpoints in Azurite). The hubs are
# fixed in a config file, so `python real.py <config.json>` writes one hub for every case.
import json
import pathlib
import sys
import time
from azure.eventhub import *
from azure.eventhub.exceptions import *
from azure.eventhub.extensions.checkpointstoreblob import BlobCheckpointStore
from azure.storage.blob import BlobServiceClient

PRODUCT = "Azure Event Hubs emulator (mcr.microsoft.com/azure-messaging/eventhubs-emulator) with azure-eventhub 5.15"
# Why in the clear: the emulators' documented placeholder and Azurite's published development key, not secrets
CONN = ("Endpoint=sb://localhost;SharedAccessKeyName=RootManageSharedAccessKey;SharedAccessKey=SAS_KEY_VALUE;"
        "UseDevelopmentEmulator=true;")
BLOBS = ("DefaultEndpointsProtocol=http;AccountName=devstoreaccount1;AccountKey=Eby8vdM02xNOcqFlqUwJPLlmEtlCDXJ1OUzFT50uSRZ6IFsuFq2UVErCz4I6tq/K1SZFPTOtr/KBHBeksoGMGw==;"
         "BlobEndpoint=http://127.0.0.1:10000/devstoreaccount1;")


def config(cases):
    hubs = [{"Name": "h-" + c["name"], "PartitionCount": str(c.get("partitions", 2)),
             "ConsumerGroups": [{"Name": "cg1"}]} for c in cases]
    return {"UserConfig": {"NamespaceConfig": [{"Type": "EventHub", "Name": "emulatorNs1", "Entities": hubs}],
                           "LoggingConfig": {"Type": "Console"}}}


def setup(n, case):
    BlobServiceClient.from_connection_string(BLOBS).create_container(f"checkpoints{n}")
    space = dict(globals())
    space.update(HUB="h-" + case["name"], NOHUB="h-none",
                 store=lambda: BlobCheckpointStore.from_connection_string(BLOBS, f"checkpoints{n}"))
    return space


if __name__ == "__main__":
    cases = [c for f in sorted(pathlib.Path(__file__).parent.glob("*.json")) if not f.name.endswith(".recorded.json")
             for c in json.loads(f.read_text())]
    pathlib.Path(sys.argv[1]).write_text(json.dumps(config(cases)))
