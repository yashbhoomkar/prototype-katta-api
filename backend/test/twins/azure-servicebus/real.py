# The real side: azure-servicebus against the Service Bus emulator on 127.0.0.1. Its entities are fixed in a config
# file, so `python real.py <config.json>` writes one with a queue of its own for every case.
import json
import pathlib
import sys
import time
from azure.servicebus import *
from azure.servicebus.exceptions import *

PRODUCT = "Azure Service Bus emulator (mcr.microsoft.com/azure-messaging/servicebus-emulator) with azure-servicebus 7.15"
# Why in the clear: the emulator's documented placeholder, not a secret
CONN = ("Endpoint=sb://localhost;SharedAccessKeyName=RootManageSharedAccessKey;SharedAccessKey=SAS_KEY_VALUE;"
        "UseDevelopmentEmulator=true;")


# Why short locks and three deliveries: a case can wait them out; the same numbers are in ours.js
def _queue(name, kind):
    return {"Name": name, "Properties": {"LockDuration": "PT5S", "MaxDeliveryCount": 3,
            "RequiresSession": kind == "sessions", "RequiresDuplicateDetection": kind == "dedup",
            "DuplicateDetectionHistoryTimeWindow": "PT20S", "DefaultMessageTimeToLive": "PT1H",
            "DeadLetteringOnMessageExpiration": False}}


def config(cases):
    sub = lambda name, rules: {"Name": name, "Properties": {"LockDuration": "PT5S", "MaxDeliveryCount": 3}, "Rules": rules}
    paid = [{"Name": "paid", "Properties": {"FilterType": "Correlation",
             "CorrelationFilter": {"Properties": {"kind": "paid"}}}}]
    queues = [_queue(f"q-{c['name']}"[:50], c.get("kind")) for c in cases if c.get("kind") != "topic"]
    topics = [{"Name": f"q-{c['name']}"[:50], "Properties": {"DefaultMessageTimeToLive": "PT1H"},
               "Subscriptions": [sub("billing", []), sub("audit", paid)]} for c in cases if c.get("kind") == "topic"]
    return {"UserConfig": {"Namespaces": [{"Name": "sbemulatorns", "Queues": queues, "Topics": topics}],
                           "Logging": {"Type": "Console"}}}


_OPEN = []


def setup(n, case):
    # Why closed: the emulator takes only ten connections for the whole namespace
    while _OPEN:
        _OPEN.pop().close()
    client = ServiceBusClient.from_connection_string(CONN)
    _OPEN.append(client)
    name = f"q-{case['name']}"[:50]
    space = dict(globals())
    space.update(client=client, NAME=name, NOWHERE="q-none")
    return space


if __name__ == "__main__":
    cases = [c for f in sorted(pathlib.Path(__file__).parent.glob("*.json")) if not f.name.endswith(".recorded.json")
             for c in json.loads(f.read_text())]
    pathlib.Path(sys.argv[1]).write_text(json.dumps(config(cases)))
