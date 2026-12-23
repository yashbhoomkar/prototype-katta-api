"""`from katta.azure import functions as func`: the Python v2 programming model's app and decorators.

Why this file only records: a decorator says what a function needs; checking it against the canvas and running it is
functions_host.py's work. So nothing here can reach the world, a part or anything but what the reader wrote.
Decorator names, parameters and defaults are those of azure-functions 2.4.0 (installed package, read 2026-12-23);
fields a real host passes through (**kwargs) are accepted.
"""

import re
import sys
import types

from . import functions_types as t

# Why a table: each of these exists so the reader learns, at build, that the service has no simulator here yet (and
# not an AttributeError that reads as a typo). decorator -> why
_DURABLE = "Durable Functions are not available yet: there is no Durable Task simulator"
_DAPR = "Dapr bindings are not available yet: there is no Dapr sidecar simulator"
_MCP = "MCP triggers are not available yet: there is no Model Context Protocol simulator"
_OPENAI = "the OpenAI extension's bindings are not available yet: there is no model or vector simulator behind them"
_MYSQL = "MySQL bindings are not available yet: the SQL part speaks PostgreSQL's dialect, not MySQL's"
UNSUPPORTED = {
    "orchestration_trigger": _DURABLE, "entity_trigger": _DURABLE, "activity_trigger": _DURABLE,
    "durable_client_input": _DURABLE,
    "dapr_service_invocation_trigger": _DAPR, "dapr_binding_trigger": _DAPR, "dapr_topic_trigger": _DAPR,
    "dapr_state_input": _DAPR, "dapr_secret_input": _DAPR, "dapr_state_output": _DAPR, "dapr_invoke_output": _DAPR,
    "dapr_publish_output": _DAPR, "dapr_binding_output": _DAPR,
    "mcp_tool_trigger": _MCP, "mcp_tool": _MCP, "mcp_tool_property": _MCP, "mcp_resource_trigger": _MCP,
    "mcp_prompt_trigger": _MCP,
    "text_completion_input": _OPENAI, "assistant_create_output": _OPENAI, "assistant_query_input": _OPENAI,
    "assistant_post_input": _OPENAI, "assistant_skill_trigger": _OPENAI, "embeddings_input": _OPENAI,
    "embeddings_store_output": _OPENAI, "semantic_search_input": _OPENAI,
    "mysql_trigger": _MYSQL, "mysql_input": _MYSQL, "mysql_output": _MYSQL,
    "connector_trigger": "connector triggers are not available yet: there is no connector simulator",
    "warm_up_trigger": "the warmup trigger is not available yet: set the part's warm instances on the canvas instead",
}

# Why: generic bindings name their type as function.json does; this is the decorator each one stands for
_GENERIC = {
    "httptrigger": "http", "http": "http_out", "queuetrigger": "queue", "queue": "queue", "blobtrigger": "blob",
    "blob": "blob", "table": "table", "servicebustrigger": "bus", "servicebus": "bus", "eventhubtrigger": "eventhub",
    "eventhub": "eventhub", "eventgridtrigger": "eventgrid", "eventgrid": "eventgrid", "cosmosdbtrigger": "cosmos",
    "cosmosdb": "cosmos", "sqltrigger": "sql", "sql": "sql", "kafkatrigger": "kafka", "kafka": "kafka",
    "timertrigger": "timer",
}


def _snake(name):
    """function.json's camelCase field as the decorator's parameter name (queueName -> queue_name)."""
    return re.sub(r"(?<=[a-z0-9])([A-Z])", r"_\1", name).lower()


class Declared:
    """What one decorator declared: the kind, the direction, the argument it fills and where it was written."""

    __slots__ = ("kind", "direction", "arg", "params", "decorator", "file", "line")

    # Why the line: every finding names the decorator that caused it
    def __init__(self, kind, direction, arg, params, decorator, file, line):
        self.kind, self.direction, self.arg, self.params = kind, direction, arg, params
        self.decorator, self.file, self.line = decorator, file, line


class FunctionBuilder:
    """A decorated function: still callable, as the SDK's is, so a reader's test can call it."""

    __slots__ = ("_fn", "_declared", "_name", "_retry", "_http_type")

    # Why: decorators collect on one object
    def __init__(self, fn):
        self._fn, self._declared, self._name, self._retry, self._http_type = fn, [], None, None, "function"

    # Why: `open_link(req)` works directly in the SDK
    def __call__(self, *args, **kwargs):
        return self._fn(*args, **kwargs)

    # Why: the SDK's accessors on what get_functions returns
    def get_function_name(self):
        return self._name or self._fn.__name__

    # Why: as above
    def get_user_function(self):
        return self._fn


# Why one place: every decorator ends here, and remembers the reader's file and line that wrote it
def _decorator(api, declared_of):
    frame = sys._getframe(1)
    # Why walk out of this file: decorators call each other on the way here
    while frame.f_code.co_filename == _decorator.__code__.co_filename:
        frame = frame.f_back
    file, line = frame.f_code.co_filename, frame.f_lineno

    # Why: decorators stack, so the second one receives the builder the first returned
    def apply(target):
        if isinstance(target, FunctionBuilder):
            builder = target
        elif callable(target):
            builder = FunctionBuilder(target)
        else:
            raise ValueError("Unsupported type for function app decorator found.")
        if builder not in api._function_builders:
            api._function_builders.append(builder)
        for declared in declared_of(builder, file, line):
            if declared.direction == "trigger" and any(d.direction == "trigger" for d in builder._declared):
                raise ValueError(f"A trigger was already registered to this function ({builder.get_function_name()}); "
                                 "a function can only have one trigger.")
            # Why at the front: decorators apply bottom up, and bindings are read top down
            builder._declared.insert(0, declared)
        return builder

    return apply


# Why: one binding declaration
def _binding(api, kind, direction, arg, params, decorator):
    return _decorator(api, lambda builder, file, line: [Declared(kind, direction, arg, params, decorator, file, line)])


# Why: a decorator with no simulator behind it is recorded, and refused when the world is built
def _unsupported(api, decorator, direction="in", arg=None):
    return _binding(api, "unsupported", direction, arg, {}, decorator)


class _Api:
    """Every trigger and binding decorator, shared by FunctionApp and Blueprint."""

    # Why: the functions declared on this app or blueprint, in the order they appear
    def __init__(self):
        self._function_builders = []

    # ---- settings ----------------------------------------------------------------------------------------------
    # Why: the name that appears in logs and decides the default route
    def function_name(self, name, setting_extra_fields=None):
        def declare(builder, file, line):
            builder._name = name
            return []
        return _decorator(self, declare)

    # Why: kept for code that sets it; nothing here reads it
    def http_type(self, http_type):
        def declare(builder, file, line):
            builder._http_type = http_type
            return []
        return _decorator(self, declare)

    # Why: recorded here, and allowed or refused per trigger by the host
    def retry(self, strategy, max_retry_count, delay_interval=None, minimum_interval=None, maximum_interval=None,
              setting_extra_fields=None):
        def declare(builder, file, line):
            builder._retry = Declared("retry", "setting", None, {
                "strategy": strategy, "max_retry_count": max_retry_count, "delay_interval": delay_interval,
                "minimum_interval": minimum_interval, "maximum_interval": maximum_interval}, "retry", file, line)
            return []
        return _decorator(self, declare)

    # ---- triggers ----------------------------------------------------------------------------------------------
    def route(self, route=None, trigger_arg_name="req", binding_arg_name="$return", methods=None, auth_level=None,
              trigger_extra_fields=None, binding_extra_fields=None):
        def declare(builder, file, line):
            return [Declared("http_out", "out", binding_arg_name, {}, "route", file, line),
                    Declared("http", "trigger", trigger_arg_name,
                             {"route": route, "methods": methods, "auth_level": auth_level}, "route", file, line)]
        return _decorator(self, declare)

    # Why: the host holds its time to the scheduler part
    def timer_trigger(self, arg_name, schedule, run_on_startup=None, use_monitor=None, data_type=None, **kwargs):
        return _binding(self, "timer", "trigger", arg_name,
                        {"schedule": schedule, "run_on_startup": run_on_startup}, "timer_trigger")

    # Why: the SDK's second name for timer_trigger
    def schedule(self, arg_name, schedule, run_on_startup=None, use_monitor=None, data_type=None, **kwargs):
        return _binding(self, "timer", "trigger", arg_name,
                        {"schedule": schedule, "run_on_startup": run_on_startup}, "schedule")

    # Why: Queue Storage starts the function; `connection` names a setting and is not needed here
    def queue_trigger(self, arg_name, queue_name, connection, data_type=None, **kwargs):
        return _binding(self, "queue", "trigger", arg_name, {"queue_name": queue_name}, "queue_trigger")

    # Why: a Service Bus queue starts the function
    def service_bus_queue_trigger(self, arg_name, connection, queue_name, data_type=None, access_rights=None,
                                  is_sessions_enabled=None, cardinality=None, auto_complete_messages=None, **kwargs):
        return _binding(self, "bus", "trigger", arg_name, {
            "queue_name": queue_name, "is_sessions_enabled": is_sessions_enabled, "cardinality": cardinality},
            "service_bus_queue_trigger")

    # Why: a subscription of a topic starts the function
    def service_bus_topic_trigger(self, arg_name, connection, topic_name, subscription_name, data_type=None,
                                  access_rights=None, is_sessions_enabled=None, cardinality=None,
                                  auto_complete_messages=None, **kwargs):
        return _binding(self, "bus", "trigger", arg_name, {
            "topic_name": topic_name, "subscription_name": subscription_name,
            "is_sessions_enabled": is_sessions_enabled, "cardinality": cardinality}, "service_bus_topic_trigger")

    # Why: an event hub starts the function, per consumer group
    def event_hub_message_trigger(self, arg_name, connection, event_hub_name, data_type=None, cardinality=None,
                                  consumer_group=None, **kwargs):
        return _binding(self, "eventhub", "trigger", arg_name, {
            "event_hub_name": event_hub_name, "cardinality": cardinality, "consumer_group": consumer_group},
            "event_hub_message_trigger")

    # Why: a Kafka topic starts the function; broker and security settings change nothing here
    def kafka_trigger(self, arg_name, topic, broker_list, event_hub_connection_string=None, consumer_group=None,
                      avro_schema=None, key_avro_schema=None, key_data_type=None, username=None, password=None,
                      ssl_key_location=None, ssl_ca_location=None, ssl_certificate_location=None,
                      ssl_key_password=None, ssl_certificate_pem=None, ssl_key_pem=None, ssl_ca_pem=None,
                      ssl_certificate_and_key_pem=None, schema_registry_url=None, schema_registry_username=None,
                      schema_registry_password=None, o_auth_bearer_method=None, o_auth_bearer_client_id=None,
                      o_auth_bearer_client_secret=None, o_auth_bearer_scope=None,
                      o_auth_bearer_token_endpoint_url=None, o_auth_bearer_extensions=None,
                      authentication_mode="NotSet", protocol="NotSet", cardinality="One", lag_threshold=1000,
                      data_type=None, **kwargs):
        return _binding(self, "kafka", "trigger", arg_name, {
            "topic": topic, "consumer_group": consumer_group, "cardinality": cardinality,
            "avro_schema": avro_schema or key_avro_schema or schema_registry_url}, "kafka_trigger")

    # Why: an Event Grid subscription starts the function
    def event_grid_trigger(self, arg_name, data_type=None, **kwargs):
        return _binding(self, "eventgrid", "trigger", arg_name, {}, "event_grid_trigger")

    # Why: recorded so the host can say what to use instead
    def blob_trigger(self, arg_name, path, connection, source=None, data_type=None, **kwargs):
        return _binding(self, "blob", "trigger", arg_name, {"path": path}, "blob_trigger")

    # Why: recorded so the host can say what to use instead
    def cosmos_db_trigger(self, arg_name, connection, database_name, container_name, lease_connection=None,
                          lease_database_name=None, lease_container_name=None,
                          create_lease_container_if_not_exists=None, leases_container_throughput=None,
                          lease_container_prefix=None, feed_poll_delay=None, lease_acquire_interval=None,
                          lease_expiration_interval=None, lease_renew_interval=None, max_items_per_invocation=None,
                          start_from_beginning=None, start_from_time=None, preferred_locations=None,
                          change_feed_mode=None, data_type=None, **kwargs):
        return _binding(self, "cosmos", "trigger", arg_name, {"container_name": container_name}, "cosmos_db_trigger")

    # Why: the older spelling, which names a collection
    def cosmos_db_trigger_v3(self, arg_name, database_name, collection_name, connection_string_setting,
                             lease_collection_name=None, lease_connection_string_setting=None,
                             lease_database_name=None, create_lease_collection_if_not_exists=None,
                             leases_collection_throughput=None, lease_collection_prefix=None,
                             checkpoint_interval=None, checkpoint_document_count=None, feed_poll_delay=None,
                             lease_renew_interval=None, lease_acquire_interval=None, lease_expiration_interval=None,
                             max_items_per_invocation=None, start_from_beginning=None, preferred_locations=None,
                             data_type=None, **kwargs):
        return _binding(self, "cosmos", "trigger", arg_name, {"container_name": collection_name},
                        "cosmos_db_trigger_v3")

    # Why: recorded so the host can say what to use instead
    def sql_trigger(self, arg_name, table_name, connection_string_setting, leases_table_name=None, data_type=None,
                    **kwargs):
        return _binding(self, "sql", "trigger", arg_name, {"table_name": table_name}, "sql_trigger")

    # Why: a trigger named by its function.json type
    def generic_trigger(self, arg_name, type, data_type=None, **kwargs):
        return self._generic(arg_name, type, "trigger", kwargs, "generic_trigger")

    # ---- inputs and outputs ------------------------------------------------------------------------------------
    # Why: writes Queue Storage messages
    def queue_output(self, arg_name, queue_name, connection, data_type=None, **kwargs):
        return _binding(self, "queue", "out", arg_name, {"queue_name": queue_name}, "queue_output")

    # Why: sends to a Service Bus queue
    def service_bus_queue_output(self, arg_name, connection, queue_name, data_type=None, access_rights=None,
                                 **kwargs):
        return _binding(self, "bus", "out", arg_name, {"queue_name": queue_name}, "service_bus_queue_output")

    # Why: publishes to a Service Bus topic
    def service_bus_topic_output(self, arg_name, connection, topic_name, subscription_name=None, data_type=None,
                                 access_rights=None, **kwargs):
        return _binding(self, "bus", "out", arg_name, {"topic_name": topic_name}, "service_bus_topic_output")

    # Why: sends events to a hub
    def event_hub_output(self, arg_name, connection, event_hub_name, data_type=None, **kwargs):
        return _binding(self, "eventhub", "out", arg_name, {"event_hub_name": event_hub_name}, "event_hub_output")

    # Why: produces Kafka records
    def kafka_output(self, arg_name, topic, broker_list, avro_schema=None, key_avro_schema=None, key_data_type=None,
                     username=None, password=None, ssl_key_location=None, ssl_ca_location=None,
                     ssl_certificate_location=None, ssl_key_password=None, ssl_certificate_pem=None,
                     ssl_key_pem=None, ssl_ca_pem=None, ssl_certificate_and_key_pem=None, schema_registry_url=None,
                     schema_registry_username=None, schema_registry_password=None, o_auth_bearer_method=None,
                     o_auth_bearer_client_id=None, o_auth_bearer_client_secret=None, o_auth_bearer_scope=None,
                     o_auth_bearer_token_endpoint_url=None, o_auth_bearer_extensions=None,
                     max_message_bytes=1000000, batch_size=10000, enable_idempotence=False,
                     message_timeout_ms=300000, request_timeout_ms=5000, max_retries=2147483647,
                     authentication_mode="NOTSET", protocol="NOTSET", linger_ms=5, data_type=None, **kwargs):
        return _binding(self, "kafka", "out", arg_name,
                        {"topic": topic, "avro_schema": avro_schema or key_avro_schema or schema_registry_url},
                        "kafka_output")

    # Why: publishes Event Grid events
    def event_grid_output(self, arg_name, topic_endpoint_uri=None, topic_key_setting=None, connection=None,
                          data_type=None, **kwargs):
        return _binding(self, "eventgrid", "out", arg_name,
                        {"topic_endpoint_uri": topic_endpoint_uri, "connection": connection}, "event_grid_output")

    # Why: reads one blob before the run
    def blob_input(self, arg_name, path, connection, data_type=None, **kwargs):
        return _binding(self, "blob", "in", arg_name, {"path": path}, "blob_input")

    # Why: writes one blob after the run
    def blob_output(self, arg_name, path, connection, data_type=None, **kwargs):
        return _binding(self, "blob", "out", arg_name, {"path": path}, "blob_output")

    # Why: reads entities before the run
    def table_input(self, arg_name, connection, table_name, row_key=None, partition_key=None, take=None, filter=None,
                    data_type=None):
        return _binding(self, "table", "in", arg_name, {
            "table_name": table_name, "row_key": row_key, "partition_key": partition_key, "take": take,
            "filter": filter}, "table_input")

    # Why: inserts entities after the run
    def table_output(self, arg_name, connection, table_name, row_key=None, partition_key=None, data_type=None):
        return _binding(self, "table", "out", arg_name, {
            "table_name": table_name, "row_key": row_key, "partition_key": partition_key}, "table_output")

    # Why: reads documents before the run
    def cosmos_db_input(self, arg_name, connection, database_name, container_name, partition_key=None, id=None,
                        sql_query=None, preferred_locations=None, data_type=None, **kwargs):
        return _binding(self, "cosmos", "in", arg_name, {
            "container_name": container_name, "id": id, "sql_query": sql_query, "partition_key": partition_key},
                        "cosmos_db_input")

    # Why: the older spelling, which names a collection
    def cosmos_db_input_v3(self, arg_name, database_name, collection_name, connection_string_setting, id=None,
                           sql_query=None, partition_key=None, data_type=None, **kwargs):
        return _binding(self, "cosmos", "in", arg_name, {
            "container_name": collection_name, "id": id, "sql_query": sql_query, "partition_key": partition_key},
                        "cosmos_db_input_v3")

    # Why: upserts documents after the run
    def cosmos_db_output(self, arg_name, connection, database_name, container_name, create_if_not_exists=None,
                         partition_key=None, container_throughput=None, preferred_locations=None, data_type=None,
                         **kwargs):
        return _binding(self, "cosmos", "out", arg_name, {"container_name": container_name}, "cosmos_db_output")

    # Why: the older spelling, which names a collection
    def cosmos_db_output_v3(self, arg_name, database_name, collection_name, connection_string_setting,
                            create_if_not_exists=None, partition_key=None, collection_throughput=None,
                            use_multiple_write_locations=None, preferred_locations=None, data_type=None, **kwargs):
        return _binding(self, "cosmos", "out", arg_name, {"container_name": collection_name}, "cosmos_db_output_v3")

    # Why: runs a query before the run
    def sql_input(self, arg_name, command_text, connection_string_setting, command_type="Text", parameters=None,
                  data_type=None, **kwargs):
        return _binding(self, "sql", "in", arg_name, {
            "command_text": command_text, "command_type": command_type, "parameters": parameters}, "sql_input")

    # Why: upserts rows after the run
    def sql_output(self, arg_name, command_text, connection_string_setting, data_type=None, **kwargs):
        return _binding(self, "sql", "out", arg_name, {"command_text": command_text}, "sql_output")

    # Why: an input named by its function.json type
    def generic_input_binding(self, arg_name, type, data_type=None, **kwargs):
        return self._generic(arg_name, type, "in", kwargs, "generic_input_binding")

    # Why: an output named by its function.json type
    def generic_output_binding(self, arg_name, type, data_type=None, **kwargs):
        return self._generic(arg_name, type, "out", kwargs, "generic_output_binding")

    # Why one translation: a generic binding is one of the typed ones spelt as function.json spells it
    def _generic(self, arg_name, type, direction, kwargs, decorator):
        kind = _GENERIC.get(str(type).lower())
        params = {_snake(k): v for k, v in kwargs.items()}
        if kind is None:
            return _binding(self, "unknown", direction, arg_name, {"type": str(type)}, decorator)
        if kind == "cosmos" and "container_name" not in params:
            params["container_name"] = params.get("collection_name")
        return _binding(self, kind, direction, arg_name, params, decorator)

    # ---- services with no simulator yet (UNSUPPORTED says why) ------------------------------------------------
    # Why each exists with the SDK's signature: copied code must reach the build check, which names the missing
    # service, instead of failing on an unknown attribute or argument
    def orchestration_trigger(self, context_name, orchestration=None):
        return _unsupported(self, "orchestration_trigger", "trigger", context_name)

    def entity_trigger(self, context_name, entity_name=None):
        return _unsupported(self, "entity_trigger", "trigger", context_name)

    def activity_trigger(self, input_name, activity=None):
        return _unsupported(self, "activity_trigger", "trigger", input_name)

    def durable_client_input(self, client_name, task_hub=None, connection_name=None):
        return _unsupported(self, "durable_client_input", "in", client_name)

    def warm_up_trigger(self, arg_name, data_type=None, **kwargs):
        return _unsupported(self, "warm_up_trigger", "trigger", arg_name)

    def connector_trigger(self, arg_name, data_type=None, delivery_mode=None, connection=None,
                          trigger_config_name=None, cardinality=None, max_batch_size=None, max_concurrent_calls=None,
                          target_pending_event_threshold=None, **kwargs):
        return _unsupported(self, "connector_trigger", "trigger", arg_name)

    def mysql_trigger(self, arg_name, table_name, connection_string_setting, leases_table_name=None, data_type=None,
                      **kwargs):
        return _unsupported(self, "mysql_trigger", "trigger", arg_name)

    def mysql_input(self, arg_name, command_text, connection_string_setting, command_type="Text", parameters=None,
                    data_type=None, **kwargs):
        return _unsupported(self, "mysql_input", "in", arg_name)

    def mysql_output(self, arg_name, command_text, connection_string_setting, data_type=None, **kwargs):
        return _unsupported(self, "mysql_output", "out", arg_name)

    def mcp_tool_trigger(self, arg_name, tool_name, description=None, tool_properties=None, data_type=None,
                         **kwargs):
        return _unsupported(self, "mcp_tool_trigger", "trigger", arg_name)

    def mcp_tool(self, metadata=None, use_result_schema=False):
        return _unsupported(self, "mcp_tool", "trigger")

    def mcp_tool_property(self, arg_name, description=None, property_type=None, is_required=True, as_array=False):
        return _unsupported(self, "mcp_tool_property", "in", arg_name)

    def mcp_resource_trigger(self, arg_name, uri, resource_name, title=None, description=None, mime_type=None,
                             size=None, metadata=None, data_type=None, **kwargs):
        return _unsupported(self, "mcp_resource_trigger", "trigger", arg_name)

    def mcp_prompt_trigger(self, arg_name, prompt_name, prompt_arguments=None, title=None, description=None,
                           metadata=None, icons=None, data_type=None, **kwargs):
        return _unsupported(self, "mcp_prompt_trigger", "trigger", arg_name)

    def dapr_service_invocation_trigger(self, arg_name, method_name, data_type=None, **kwargs):
        return _unsupported(self, "dapr_service_invocation_trigger", "trigger", arg_name)

    def dapr_binding_trigger(self, arg_name, binding_name, data_type=None, **kwargs):
        return _unsupported(self, "dapr_binding_trigger", "trigger", arg_name)

    def dapr_topic_trigger(self, arg_name, pub_sub_name, topic, route=None, data_type=None, **kwargs):
        return _unsupported(self, "dapr_topic_trigger", "trigger", arg_name)

    def dapr_state_input(self, arg_name, state_store, key, dapr_address=None, data_type=None, **kwargs):
        return _unsupported(self, "dapr_state_input", "in", arg_name)

    def dapr_secret_input(self, arg_name, secret_store_name, key, metadata, dapr_address=None, data_type=None,
                          **kwargs):
        return _unsupported(self, "dapr_secret_input", "in", arg_name)

    def dapr_state_output(self, arg_name, state_store, key, dapr_address=None, data_type=None, **kwargs):
        return _unsupported(self, "dapr_state_output", "out", arg_name)

    def dapr_invoke_output(self, arg_name, app_id, method_name, http_verb, dapr_address=None, data_type=None,
                           **kwargs):
        return _unsupported(self, "dapr_invoke_output", "out", arg_name)

    def dapr_publish_output(self, arg_name, pub_sub_name, topic, dapr_address=None, data_type=None, **kwargs):
        return _unsupported(self, "dapr_publish_output", "out", arg_name)

    def dapr_binding_output(self, arg_name, binding_name, operation, dapr_address=None, data_type=None, **kwargs):
        return _unsupported(self, "dapr_binding_output", "out", arg_name)

    def assistant_skill_trigger(self, arg_name, function_description, function_name=None,
                                parameter_description_json=None, data_type=None, **kwargs):
        return _unsupported(self, "assistant_skill_trigger", "trigger", arg_name)

    def text_completion_input(self, arg_name, prompt, ai_connection_name="", chat_model=None, temperature="0.5",
                              top_p=None, max_tokens="100", is_reasoning_model=False, data_type=None, **kwargs):
        return _unsupported(self, "text_completion_input", "in", arg_name)

    def assistant_create_output(self, arg_name, data_type=None, **kwargs):
        return _unsupported(self, "assistant_create_output", "out", arg_name)

    def assistant_query_input(self, arg_name, id, timestamp_utc, chat_storage_connection_setting="AzureWebJobsStorage",
                              collection_name="ChatState", data_type=None, **kwargs):
        return _unsupported(self, "assistant_query_input", "in", arg_name)

    def assistant_post_input(self, arg_name, id, user_message, ai_connection_name="", chat_model=None,
                             chat_storage_connection_setting="AzureWebJobsStorage", collection_name="ChatState",
                             temperature="0.5", top_p=None, max_tokens="100", is_reasoning_model=False,
                             data_type=None, **kwargs):
        return _unsupported(self, "assistant_post_input", "in", arg_name)

    def embeddings_input(self, arg_name, input, input_type, ai_connection_name="", embeddings_model=None,
                         max_chunk_length=8192, max_overlap=128, data_type=None, **kwargs):
        return _unsupported(self, "embeddings_input", "in", arg_name)

    def semantic_search_input(self, arg_name, search_connection_name, collection, query=None, ai_connection_name="",
                              embeddings_model=None, chat_model=None, system_prompt=None, max_knowledge_count=1,
                              temperature="0.5", top_p=None, max_tokens="100", is_reasoning_model=False,
                              data_type=None, **kwargs):
        return _unsupported(self, "semantic_search_input", "in", arg_name)

    def embeddings_store_output(self, arg_name, input, input_type, store_connection_name, collection,
                                ai_connection_name="", embeddings_model=None, max_chunk_length=8192,
                                max_overlap=128, data_type=None, **kwargs):
        return _unsupported(self, "embeddings_store_output", "out", arg_name)


class FunctionRegister(_Api):
    """What an app has over a blueprint: the default auth level and the registration of blueprints."""

    # Why: FunctionApp's auth level applies to routes that name none
    def __init__(self, http_auth_level=t.AuthLevel.FUNCTION):
        super().__init__()
        self._auth_level = t.AuthLevel[http_auth_level] if isinstance(http_auth_level, str) else http_auth_level

    # Why: the SDK's property
    @property
    def auth_level(self):
        return self._auth_level

    # Why: the functions of a blueprint in another file join this app
    def register_functions(self, function_container):
        if isinstance(function_container, FunctionRegister):
            raise TypeError("functions can not be type of FunctionRegister!")
        self._function_builders.extend(function_container._function_builders)

    register_blueprint = register_functions

    # Why: the SDK's listing of what was declared
    def get_functions(self):
        self.validate_function_names(self._function_builders)
        return list(self._function_builders)

    # Why: the SDK refuses two functions of one name
    def validate_function_names(self, functions):
        seen = set()
        for function in functions:
            name = function.get_function_name()
            if name in seen:
                raise ValueError(f"Function {name} does not have a unique function name. Please change "
                                 "@app.function_name() or the function method name to be unique.")
            seen.add(name)


class FunctionApp(FunctionRegister):
    """The app a function part runs: `app = func.FunctionApp()`."""


class Blueprint(_Api):
    """Functions declared apart, registered with `app.register_functions(bp)`."""


class _Asgi:
    """AsgiFunctionApp and WsgiFunctionApp. Why refused: they serve a web framework the sandbox does not have."""

    # Why at construction: the reader's line is the one to report
    def __init__(self, app, *args, **kwargs):
        raise NotImplementedError("AsgiFunctionApp and WsgiFunctionApp are not available: there is no web framework "
                                  "to wrap here. Declare routes with @app.route(...)")


# Why listed: the names `func.` has, and the ones also importable straight from katta.azure (those that no other
# Azure SDK has a class of the same name for)
TYPES = (t.AuthLevel, t.HttpMethod, t.Cardinality, t.DataType, t.AccessRights, t.BlobSource,
         t.CosmosDBChangeFeedMode, t.DeliveryMode, t.McpPropertyType, t.PromptArgument, t.Out, t.Context,
         t.HttpRequest, t.HttpResponse, t.QueueMessage, t.ServiceBusMessage, t.EventHubEvent, t.EventGridEvent,
         t.EventGridOutputEvent, t.CloudEvent, t.KafkaEvent, t.TimerRequest, t.InputStream, t.Document,
         t.DocumentList, t.SqlRow, t.SqlRowList)
SHARED = (FunctionApp, Blueprint, t.AuthLevel, t.HttpMethod, t.Cardinality, t.HttpRequest, t.HttpResponse, t.Out,
          t.Context, t.TimerRequest, t.KafkaEvent, t.InputStream)


def build():
    """The module object the reader imports as `func`. Why one per world: a reader's world never shares a namespace."""
    module = types.ModuleType("functions")
    for obj in (FunctionApp, Blueprint, *TYPES):
        setattr(module, obj.__name__, obj)
    module.AsgiFunctionApp = module.WsgiFunctionApp = _Asgi
    return module
