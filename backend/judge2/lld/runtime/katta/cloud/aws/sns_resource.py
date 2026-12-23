"""`boto3.resource("sns")`: Topic, Subscription and their collections, each action one call of the client's."""

from types import MappingProxyType, SimpleNamespace

from .engine import Collection, Resource


def build(client):
    """The service resource of one client."""

    class Base(Resource):
        _client, _service = client, "sns"

        @property
        def attributes(self):
            if self.meta.data is None:
                self.load()
            return self.meta.data

    class Topic(Base):
        _identifiers = ("arn",)
        _attributes = MappingProxyType({})

        def load(self):
            self.meta.data = client.get_topic_attributes(TopicArn=self.arn)["Attributes"]

        def publish(self, **kwargs):
            return client.publish(TopicArn=self.arn, **kwargs)

        def publish_batch(self, **kwargs):
            return client.publish_batch(TopicArn=self.arn, **kwargs)

        def subscribe(self, **kwargs):
            return client.subscribe(TopicArn=self.arn, **kwargs)

        @property
        def subscriptions(self):
            return _collection("list_subscriptions_by_topic", "Subscriptions", "SubscriptionArn", Subscription,
                               TopicArn=self.arn)

    class Subscription(Base):
        _identifiers = ("arn",)
        _attributes = MappingProxyType({})

        def load(self):
            self.meta.data = client.get_subscription_attributes(SubscriptionArn=self.arn)["Attributes"]

        def delete(self):
            return client.unsubscribe(SubscriptionArn=self.arn)

    def _collection(method, key, arn, cls, **given):
        def pages(params, size):
            for page in client.get_paginator(method).paginate(**given, **params):
                yield [cls(item[arn]) for item in page[key]]
        return Collection(pages)

    class ServiceResource:
        """`boto3.resource("sns")`."""

        meta = SimpleNamespace(client=client, service_name="sns")

        def Topic(self, arn):
            return Topic(arn)

        def Subscription(self, arn):
            return Subscription(arn)

        def create_topic(self, **kwargs):
            return client.create_topic(**kwargs)

        @property
        def topics(self):
            return _collection("list_topics", "Topics", "TopicArn", Topic)

        @property
        def subscriptions(self):
            return _collection("list_subscriptions", "Subscriptions", "SubscriptionArn", Subscription)

        def get_available_subresources(self):
            return ["Subscription", "Topic"]

    return ServiceResource()
