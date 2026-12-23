"""`boto3.resource("sqs")`: Queue, Message and the queue collection, each action one call of the client's."""

from types import MappingProxyType, SimpleNamespace

from .engine import Collection, Resource


def build(client):
    """The service resource of one client."""

    class Base(Resource):
        _client, _service = client, "sqs"

    class Queue(Base):
        _identifiers = ("url",)
        _attributes = MappingProxyType({})

        @property
        def attributes(self):
            if self.meta.data is None:
                self.load()
            return self.meta.data

        def load(self):
            self.meta.data = client.get_queue_attributes(QueueUrl=self.url, AttributeNames=["All"])["Attributes"]

        def send_message(self, **kwargs):
            return client.send_message(QueueUrl=self.url, **kwargs)

        def send_messages(self, **kwargs):
            return client.send_message_batch(QueueUrl=self.url, **kwargs)

        def receive_messages(self, **kwargs):
            found = client.receive_message(QueueUrl=self.url, **kwargs).get("Messages", ())
            return [Message(self.url, m["ReceiptHandle"], data=m) for m in found]

        def delete_messages(self, **kwargs):
            return client.delete_message_batch(QueueUrl=self.url, **kwargs)

        def change_message_visibility_batch(self, **kwargs):
            return client.change_message_visibility_batch(QueueUrl=self.url, **kwargs)

        def purge(self, **kwargs):
            return client.purge_queue(QueueUrl=self.url, **kwargs)

        def delete(self, **kwargs):
            return client.delete_queue(QueueUrl=self.url, **kwargs)

        def set_attributes(self, **kwargs):
            return client.set_queue_attributes(QueueUrl=self.url, **kwargs)

        def Message(self, receipt_handle):
            return Message(self.url, receipt_handle)

    class Message(Base):
        _identifiers = ("queue_url", "receipt_handle")
        _attributes = MappingProxyType({"attributes": "Attributes", "body": "Body", "md5_of_body": "MD5OfBody",
                                        "md5_of_message_attributes": "MD5OfMessageAttributes",
                                        "message_attributes": "MessageAttributes", "message_id": "MessageId"})

        def delete(self):
            return client.delete_message(QueueUrl=self.queue_url, ReceiptHandle=self.receipt_handle)

        def change_visibility(self, **kwargs):
            return client.change_message_visibility(QueueUrl=self.queue_url, ReceiptHandle=self.receipt_handle,
                                                    **kwargs)

        def Queue(self):
            return Queue(self.queue_url)

    def queues(params, size):
        for page in client.get_paginator("list_queues").paginate(
                **params, **({} if size is None else {"PaginationConfig": {"PageSize": size}})):
            yield [Queue(url) for url in page.get("QueueUrls", ())]

    class ServiceResource:
        """`boto3.resource("sqs")`."""

        meta = SimpleNamespace(client=client, service_name="sqs")

        def Queue(self, url):
            return Queue(url)

        def Message(self, queue_url, receipt_handle):
            return Message(queue_url, receipt_handle)

        def get_queue_by_name(self, **kwargs):
            return Queue(client.get_queue_url(**kwargs)["QueueUrl"])

        def create_queue(self, **kwargs):
            return client.create_queue(**kwargs)

        @property
        def queues(self):
            return Collection(queues)

        def get_available_subresources(self):
            return ["Message", "Queue"]

    return ServiceResource()
