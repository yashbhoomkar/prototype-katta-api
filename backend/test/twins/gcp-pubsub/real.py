# The real side: google-cloud-pubsub against the Pub/Sub emulator on 127.0.0.1; no credential is used.
import os
import time
os.environ["PUBSUB_EMULATOR_HOST"] = "127.0.0.1:18085"
from google.api_core import exceptions
from google.cloud import pubsub_v1

PRODUCT = "Google Pub/Sub emulator (google-cloud-cli:emulators) with google-cloud-pubsub 2.44"


def setup(n, case):
    pub, sub = pubsub_v1.PublisherClient(publisher_options=pubsub_v1.types.PublisherOptions(
        enable_message_ordering=True)), pubsub_v1.SubscriberClient()
    topic = pub.topic_path("twin", f"t{n}")
    pub.create_topic(request={"name": topic})
    dead = pub.topic_path("twin", f"dead{n}")
    pub.create_topic(request={"name": dead})
    sub.create_subscription(request={"name": sub.subscription_path("twin", f"graveyard{n}"), "topic": dead})
    for s in case.get("subs", [{"name": "reader"}]):
        request = {"name": sub.subscription_path("twin", f"{s['name']}{n}"), "topic": topic,
                   "ack_deadline_seconds": s.get("ack", 10), "enable_message_ordering": s.get("ordering", False)}
        if "filter" in s:
            request["filter"] = " AND ".join(f'attributes.{k} = "{v}"' for k, v in s["filter"].items())
        if "dead" in s:
            request["dead_letter_policy"] = {"dead_letter_topic": dead, "max_delivery_attempts": s["dead"]}
        sub.create_subscription(request=request)
    space = dict(globals())
    space.update(pub=pub, sub=sub, TOPIC=topic, NOTOPIC=pub.topic_path("twin", f"none{n}"),
                 S=lambda name: sub.subscription_path("twin", f"{name}{n}"))
    return space
