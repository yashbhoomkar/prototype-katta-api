# Our side of the same names.
import time
from katta.gcp import pubsub_v1, exceptions
pub = pubsub_v1.PublisherClient(publisher_options=pubsub_v1.types.PublisherOptions(enable_message_ordering=True))
sub = pubsub_v1.SubscriberClient()
TOPIC = pub.topic_path("twin", "shop")
NOTOPIC = pub.topic_path("twin", "none")
def S(name):
    return sub.subscription_path("twin", name)
