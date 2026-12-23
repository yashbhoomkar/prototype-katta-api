"""`from katta.gcp import eventarc_publishing_v1`: publishing custom events to a channel or a message bus, over the
pub/sub parts.

Why this shape: names, arguments and errors are google-cloud-eventarc-publishing 0.10.2's (read 2026-12-23). A channel
or bus is a topic of a pub/sub part with the same name; an event is published to it as a CloudEvent in the Pub/Sub
binding (its context attributes as `ce-` message attributes, its data as the message), so subscription filters work
like Eventarc triggers ("ce-type") and a function subscriber gets the CloudEvent. Managing triggers and channels
(eventarc_v1) is refused: they are drawn and declared, not made from code.
"""

import json

from . import common, errors

_WHERE = ("draw a Pub/Sub or Eventarc part and declare the channel as a topic under `topics:` in {part}.yaml; a "
          "trigger is a subscription of that topic (`to:` a function, `filter:` on ce-type)")


# Why: the proto's typed wrapper of an extension attribute, which copied code fills
class CloudEventAttributeValue(common.Message):
    _fields = {"ce_boolean": False, "ce_integer": 0, "ce_string": "", "ce_bytes": b"", "ce_uri": "",
               "ce_uri_ref": "", "ce_timestamp": None}


class CloudEvent(common.Message):
    """The proto CloudEvent of the publishing API."""

    _fields = {"id": "", "source": "", "spec_version": "1.0", "type": "", "attributes": dict, "binary_data": b"",
               "text_data": "", "proto_data": None}


# Why: the reply is empty, and code may still hold it
class PublishResponse(common.Message):
    _fields = {}


# Why: the reply type of its method, for code that names it
class PublishEventsResponse(common.Message):
    _fields = {}


# Why: the reply type of its method, for code that names it
class PublishChannelConnectionEventsResponse(common.Message):
    _fields = {}


def _text(value):
    """An attribute of a CloudEvent as text."""
    if isinstance(value, CloudEventAttributeValue):
        value = next(iter(value.as_dict().values()), "")
    if isinstance(value, dict):
        value = next(iter(value.values()), "")
    return value.decode("utf-8") if isinstance(value, bytes) else str(value)


def _from_json(text):
    """(data bytes, ce- attributes) of one CloudEvent in its JSON format."""
    try:
        event = json.loads(text)
    except ValueError:
        event = None
    if not isinstance(event, dict) or not all(event.get(k) for k in ("id", "source", "type", "specversion")):
        raise errors.InvalidArgument("a CloudEvent needs id, source, specversion and type")
    data = event.pop("data", None)
    event.pop("data_base64", None)
    attributes = {f"ce-{k}": _text(v) for k, v in event.items()}
    if data is None:
        return b"", attributes
    if not isinstance(data, str):
        attributes.setdefault("ce-datacontenttype", "application/json")
        data = json.dumps(data)
    return data.encode("utf-8"), attributes


# Why: both publish forms end as the same data and attributes
def _from_proto(event):
    event = event if isinstance(event, CloudEvent) else CloudEvent(event)
    if not (event.id and event.source and event.type):
        raise errors.InvalidArgument("a CloudEvent needs id, source, specversion and type")
    attributes = {f"ce-{k}": _text(v) for k, v in event.attributes.items()}
    attributes.update({"ce-id": event.id, "ce-source": event.source, "ce-type": event.type,
                       "ce-specversion": event.spec_version})
    return (event.binary_data or event.text_data.encode("utf-8")), attributes


class PublisherClient:
    """eventarc_publishing_v1.PublisherClient. `_io`: (find, parts, call)."""

    _io = None

    # Why: any credentials or transport are accepted
    def __init__(self, credentials=None, transport=None, client_options=None, client_info=None):
        pass

    # Why: copied code closes its clients
    def close(self):
        return None

    # Why: the samples open clients in `with`
    def __enter__(self):
        return self

    # Why: nothing to release, and no error is swallowed
    def __exit__(self, *exc):
        return None

    # Why: the samples build names with it, and the arrow check reads it
    @staticmethod
    def channel_path(project, location, channel):
        return f"projects/{project}/locations/{location}/channels/{channel}"

    # Why: the same, for third-party channels
    @staticmethod
    def channel_connection_path(project, location, channel_connection):
        return f"projects/{project}/locations/{location}/channelConnections/{channel_connection}"

    # Why: the same, for Eventarc Advanced
    @staticmethod
    def message_bus_path(project, location, message_bus):
        return f"projects/{project}/locations/{location}/messageBuses/{message_bus}"

    def _publish(self, path, collection, events):
        """One publish request of checked events to the topic the channel or bus is."""
        pieces = str(path).split("/")
        if len(pieces) != 6 or pieces[4] != collection:
            raise errors.InvalidArgument(f"Invalid resource name: {path}")
        part = self._io[0](pieces[5])
        if part is None:
            raise errors.NotFound(f"Resource '{path}' was not found")
        if not events:
            raise errors.InvalidArgument("No events to publish.")
        self._io[2](part, "gcp.publish", (), {"TopicName": pieces[5], "messages": [
            {"data": data, "attributes": attributes, "ordering_key": ""} for data, attributes in events]})

    # Why: Eventarc Advanced's call: one event to a bus
    def publish(self, request=None, *, message_bus=None, proto_message=None, json_message=None, avro_message=None,
                retry=None, timeout=None, metadata=()):
        asked = common.request(request, "message_bus proto_message json_message avro_message",
                               message_bus=message_bus, proto_message=proto_message, json_message=json_message,
                               avro_message=avro_message)
        if "avro_message" in asked:
            raise errors.MethodNotImplemented("Avro events are not simulated: publish json_message or proto_message")
        if ("json_message" in asked) == ("proto_message" in asked):
            raise errors.InvalidArgument("Set exactly one of proto_message, json_message or avro_message.")
        event = _from_json(asked["json_message"]) if "json_message" in asked else _from_proto(asked["proto_message"])
        self._publish(asked.get("message_bus"), "messageBuses", [event])
        return PublishResponse()

    # Why: the channel call of the samples
    def publish_events(self, request=None, *, channel=None, events=None, text_events=None, retry=None, timeout=None,
                       metadata=()):
        asked = common.request(request, "channel events text_events", channel=channel, events=events,
                               text_events=text_events)
        self._publish(asked.get("channel"), "channels", _events(asked))
        return PublishEventsResponse()

    # Why: what a third-party provider publishes with
    def publish_channel_connection_events(self, request=None, *, channel_connection=None, events=None,
                                          text_events=None, retry=None, timeout=None, metadata=()):
        asked = common.request(request, "channel_connection events text_events",
                               channel_connection=channel_connection, events=events, text_events=text_events)
        self._publish(asked.get("channel_connection"), "channelConnections", _events(asked))
        return PublishChannelConnectionEventsResponse()


# Why: the two list methods take the same fields
def _events(asked):
    if asked.get("events"):
        raise errors.MethodNotImplemented("packed protobuf events (`events`) are not simulated: send the CloudEvents "
                                          "as JSON strings in `text_events`")
    return [_from_json(text) for text in asked.get("text_events") or ()]


class EventarcClient:
    """eventarc_v1.EventarcClient: every operation manages something drawn or declared."""

    # Why: a client can be made; only its calls refuse
    def __init__(self, *args, **kwargs):
        pass

    # Why: all of these say where the thing is drawn or declared
    def _refuse(self, method, where, args, kwargs):
        return common.refusal(method, where, None, False)


common.management(EventarcClient, "cancel_operation create_channel create_channel_connection create_enrollment "
                                  "create_google_api_source create_message_bus create_pipeline create_trigger "
                                  "delete_channel delete_channel_connection delete_enrollment "
                                  "delete_google_api_source delete_message_bus delete_operation delete_pipeline "
                                  "delete_trigger get_channel get_channel_connection get_enrollment "
                                  "get_google_api_source get_google_channel_config get_iam_policy get_location "
                                  "get_message_bus get_operation get_pipeline get_provider get_trigger "
                                  "list_channel_connections list_channels list_enrollments list_google_api_sources "
                                  "list_locations list_message_bus_enrollments list_message_buses list_operations "
                                  "list_pipelines list_providers list_triggers set_iam_policy test_iam_permissions "
                                  "update_channel update_enrollment update_google_api_source "
                                  "update_google_channel_config update_message_bus update_pipeline update_trigger",
                  _WHERE)


class FunctionServiceClient:
    """functions_v2.FunctionServiceClient: deploying a function is drawing it."""

    # Why: a client can be made; only its calls refuse
    def __init__(self, *args, **kwargs):
        pass

    # Why: a function is not deployed from code here
    def _refuse(self, method, where, args, kwargs):
        return common.refusal(method, where, None, False)


common.management(FunctionServiceClient, "create_function delete_function generate_download_url generate_upload_url "
                                         "get_function get_iam_policy get_operation list_functions list_locations "
                                         "list_operations list_runtimes set_iam_policy test_iam_permissions "
                                         "update_function",
                  "a function is a function part on the canvas with its code in {part}.py")


def build(find, parts, call):
    """{name: module} of `eventarc_publishing_v1`, `eventarc_v1` and `functions_v2` for one world."""
    client = type("PublisherClient", (PublisherClient,), {"_io": (find, parts, call),
                                                          "__doc__": PublisherClient.__doc__})
    names = {cls.__name__: cls for cls in (CloudEvent, CloudEventAttributeValue, PublishResponse,
                                           PublishEventsResponse, PublishChannelConnectionEventsResponse)}
    return {"eventarc_publishing_v1": common.namespace("eventarc_publishing_v1", {
                "PublisherClient": client, **names, "types": common.namespace("types", names)}),
            "eventarc_v1": common.namespace("eventarc_v1", {"EventarcClient": EventarcClient}),
            "functions_v2": common.namespace("functions_v2", {"FunctionServiceClient": FunctionServiceClient})}
