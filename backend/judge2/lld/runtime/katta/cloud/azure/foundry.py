"""Microsoft Foundry models over the model endpoint parts: the `openai` clients (OpenAI, AzureOpenAI) that Microsoft's
quickstart leads with, azure-ai-inference's ChatCompletionsClient and azure-ai-projects' AIProjectClient.

The answer is the one the part's file gives for a word of the last message; nothing is generated. One question with no
history is the call `ml_model("name").generate` makes, so state, cost and time are the same through both. Signatures
follow openai 2.x, azure-ai-inference 1.0.0b9 and azure-ai-projects 2.12.1.
"""

import json

from ...parts import mlmodel_native  # noqa: F401  (adds conversations to the part)
from ..common import management
from . import managed
from .common import options
from .errors import HttpResponseError, ServiceRequestError, ServiceResponseTimeoutError

_WHERE = "a model and its deployments are declared in the model's file (.yaml) and set in the portal at work"
_NO_STREAM = "streaming is not simulated: the answer is made in one piece; leave stream out"
_NO_TOOLS = "tool calls are not simulated: the answers are the text of the model's file"
_NO_EMBEDDINGS = "the model endpoint makes no embeddings: put the vectors in your data and search them with vector()"
_NO_AGENTS = "hosted agents and their sessions are not simulated: call a model with get_openai_client()"
# Why: the management operations of the project client, by the object that has them (azure-ai-projects 2.12.1)
_PROJECT_MANAGEMENT = {
    "agent_insight_monitors": ("begin_create_run cancel_run create delete get get_insight get_run list list_insights list_runs "
               "reset update update_insight "),
    "agents": ("begin_create_optimization_job cancel_optimization_job create_from_prompt create_version "
               "create_version_from_code create_version_from_manifest delete delete_optimization_job "
               "delete_version disable download_code download_optimization_job_file enable "
               "estimate_optimization_job get get_authorization get_microsoft365_package "
               "get_microsoft365_publish_defaults get_optimization_candidate get_optimization_job get_version "
               "grant_authorization list list_optimization_candidates list_optimization_jobs list_versions "
               "promote_optimization_candidate publish_to_microsoft365 revoke_authorization "
               "unpublish_from_microsoft365 update_details "),
    "connections": ("get get_default list "),
    "datasets": ("begin_create_generation_job cancel_generation_job create_or_update delete delete_generation_job "
               "get get_credentials get_generation_job list list_generation_jobs list_versions pending_upload "
               "upload_file upload_folder "),
    "deployments": ("get list "),
    "evaluation_rules": ("create_or_update delete get list "),
    "evaluators": ("begin_create_generation_job cancel_generation_job create_version delete_generation_job "
               "delete_version get_generation_job get_version list list_generation_jobs list_versions "
               "update_version "),
    "indexes": ("create_or_update delete get list list_versions "),
    "skills": ("create create_from_files delete delete_version download download_version get get_version list "
               "list_versions update "),
    "telemetry": ("get_application_insights_connection_string "),
    "toolboxes": ("create_version delete delete_version get get_version invoke_latest_toolbox_mcp list "
               "list_versions update "),
}


class OpenAIError(Exception):
    """openai.OpenAIError: the base of the openai library's errors."""


class APIError(OpenAIError):
    """openai.APIError, with the message the service sent."""

    # Why the SDK's attributes: copied code logs e.message and e.status_code
    def __init__(self, message, status_code=None, code=None):
        super().__init__(message)
        self.message, self.status_code, self.code, self.body = message, status_code, code, None


class APIConnectionError(APIError):
    """The request never reached the service."""


class APITimeoutError(APIConnectionError):
    """The answer took too long."""


class APIStatusError(APIError):
    """The service answered with an error status."""


class BadRequestError(APIStatusError):
    """400."""


class NotFoundError(APIStatusError):
    """404: no such deployment."""


class RateLimitError(APIStatusError):
    """429: over the tokens or requests a minute."""


def _openai_error(err):
    """An Azure-shaped error as the openai library raises it."""
    if isinstance(err, ServiceResponseTimeoutError):
        return APITimeoutError("Request timed out.")
    if isinstance(err, ServiceRequestError):
        return APIConnectionError("Connection error.")
    cls = {400: BadRequestError, 404: NotFoundError, 429: RateLimitError}.get(err.status_code, APIStatusError)
    return cls(f"Error code: {err.status_code} - {err.message}", err.status_code, err.error_code)


def _text_of(content):
    """A message's content as text: a string, or a list of text blocks."""
    if isinstance(content, str):
        return content
    if isinstance(content, (list, tuple)):
        out = []
        for block in content:
            if not isinstance(block, dict) or block.get("type") not in ("text", "input_text", "output_text"):
                raise BadRequestError("only text content is simulated", 400, "invalid_request_error")
            out.append(block.get("text", ""))
        return "".join(out)
    raise BadRequestError("content must be a string or a list of text blocks", 400, "invalid_request_error")


class Answer(managed.Model):
    """A response object: fields as attributes, model_dump() as openai's pydantic models."""

    # Why both names: openai calls it model_dump, azure as_dict
    def model_dump(self, **kwargs):
        return dict(self)

    def model_dump_json(self, indent=None, **kwargs):
        return json.dumps(self, indent=indent)


def _conversation(messages):
    """(every earlier text, the newest text) of a list of role/content messages."""
    if not isinstance(messages, (list, tuple)) or not messages:
        raise BadRequestError("messages must be a non-empty list", 400, "invalid_request_error")
    texts = []
    for message in messages:
        if not isinstance(message, dict) or "role" not in message:
            raise BadRequestError("each message needs a role and content", 400, "invalid_request_error")
        texts.append(_text_of(message.get("content")))
    return "".join(texts[:-1]), texts[-1]


class _Message(dict):
    """What the three azure-ai-inference message classes are: a dict with a role."""

    # Why `content` first: the SDK's classes take it positionally
    def __init__(self, content=None, **more):
        super().__init__(role=self.role, content=content, **more)


class SystemMessage(_Message):
    """azure.ai.inference.models.SystemMessage."""

    role = "system"


class UserMessage(_Message):
    """azure.ai.inference.models.UserMessage."""

    role = "user"


class AssistantMessage(_Message):
    """azure.ai.inference.models.AssistantMessage."""

    role = "assistant"


class DeveloperMessage(_Message):
    """azure.ai.inference.models.DeveloperMessage."""

    role = "developer"


def build(world):
    """{name: object} of the model clients for this world."""
    find, parts, call = managed.road(world, "ml-model", "model", "ml_model", managed.named_or_only)

    def ask(address, context, last, max_tokens):
        """One request to the model. Why two ops: a single question is what generate() does, at the same cost."""
        part = managed.pick(find, "model", address)
        if max_tokens is not None and (type(max_tokens) is not int or max_tokens < 1):
            raise managed.error(400, "invalid_request_error", "max_tokens must be a whole number, 1 or more")
        if context:
            return call(part, "converse", (context, last, max_tokens))
        return call(part, "generate", (last, max_tokens))

    class _Completions:
        """client.chat.completions"""

        __slots__ = ("_address", "_model")

        def __init__(self, address, model):
            self._address, self._model = address, model

        @options("temperature top_p n seed stop presence_penalty frequency_penalty user response_format "
                 "reasoning_effort extra_headers extra_query extra_body store metadata logit_bias logprobs")
        def create(self, *, messages, model=None, max_tokens=None, max_completion_tokens=None, stream=False,
                   tools=None, tool_choice=None, functions=None, **kwargs):
            if stream:
                raise BadRequestError(_NO_STREAM, 400, "invalid_request_error")
            if tools or functions:
                raise BadRequestError(_NO_TOOLS, 400, "invalid_request_error")
            if not (model or self._model):
                raise TypeError("Missing required argument: 'model'")
            context, last = _conversation(messages)
            try:
                reply = ask(self._address, context, last, max_completion_tokens or max_tokens)
            except (HttpResponseError, ServiceRequestError, ServiceResponseTimeoutError) as err:
                raise _openai_error(err) from None
            usage = reply["usage"]
            finish = "length" if reply["stop_reason"] == "max_tokens" else "stop"
            message = Answer(role="assistant", content=reply["text"], refusal=None, tool_calls=None)
            return Answer(id="chatcmpl-katta", object="chat.completion", model=model or self._model,
                          choices=[Answer(index=0, finish_reason=finish, message=message)],
                          usage=Answer(prompt_tokens=usage["inputTokens"], completion_tokens=usage["outputTokens"],
                                       total_tokens=usage["totalTokens"]))

    class _Chat:
        __slots__ = ("completions",)

        def __init__(self, address, model):
            self.completions = _Completions(address, model)

    class _Responses:
        """client.responses"""

        __slots__ = ("_address", "_model")

        def __init__(self, address, model):
            self._address, self._model = address, model

        @options("temperature top_p store metadata reasoning user text extra_headers extra_query extra_body")
        def create(self, *, input=None, model=None, instructions=None, max_output_tokens=None, stream=False,
                   tools=None, previous_response_id=None, **kwargs):
            if stream:
                raise BadRequestError(_NO_STREAM, 400, "invalid_request_error")
            if tools:
                raise BadRequestError(_NO_TOOLS, 400, "invalid_request_error")
            if previous_response_id:
                raise BadRequestError("stored responses are not simulated: send the history in input", 400,
                                      "invalid_request_error")
            if not (model or self._model):
                raise TypeError("Missing required argument: 'model'")
            context, last = ("", input) if isinstance(input, str) else _conversation(input)
            try:
                reply = ask(self._address, (instructions or "") + context, last, max_output_tokens)
            except (HttpResponseError, ServiceRequestError, ServiceResponseTimeoutError) as err:
                raise _openai_error(err) from None
            usage, cut = reply["usage"], reply["stop_reason"] == "max_tokens"
            content = [Answer(type="output_text", text=reply["text"], annotations=[])]
            return Answer(id="resp_katta", object="response", model=model or self._model,
                          status="incomplete" if cut else "completed", output_text=reply["text"],
                          output=[Answer(type="message", role="assistant", content=content)],
                          usage=Answer(input_tokens=usage["inputTokens"], output_tokens=usage["outputTokens"],
                                       total_tokens=usage["totalTokens"]))

    class _Embeddings:
        __slots__ = ()

        def create(self, *args, **kwargs):
            raise BadRequestError(_NO_EMBEDDINGS, 400, "invalid_request_error")

    class OpenAI:
        """openai.OpenAI pointed at a Foundry resource by `base_url`."""

        __slots__ = ("chat", "responses", "embeddings")

        # Why keys are accepted and never read: nothing here checks a credential
        def __init__(self, *, api_key=None, base_url=None, azure_endpoint=None, api_version=None,
                     azure_deployment=None, azure_ad_token=None, azure_ad_token_provider=None, organization=None,
                     project=None, timeout=None, max_retries=2, default_headers=None, default_query=None):
            address = base_url or azure_endpoint
            if not address:
                raise OpenAIError("base_url (or azure_endpoint) must name the Foundry resource")
            self.chat = _Chat(address, azure_deployment)
            self.responses = _Responses(address, azure_deployment)
            self.embeddings = _Embeddings()

        def close(self):
            """Nothing is connected."""

        def __enter__(self):
            return self

        def __exit__(self, *exc):
            return False

    class AzureOpenAI(OpenAI):
        """openai.AzureOpenAI: the same client, made from azure_endpoint and api_version."""

        __slots__ = ()

    class _Inference:
        """What azure-ai-inference's three clients share."""

        __slots__ = ("_address", "_defaults")

        def __init__(self, endpoint, credential, **defaults):
            self._address, self._defaults = endpoint, defaults

        @options()
        def get_model_info(self, **kwargs):
            name = managed.pick(find, "model", self._address)
            return Answer(model_name=self._defaults.get("model") or name, model_type=self.model_type,
                          model_provider_name="katta")

        def close(self):
            """Nothing is connected."""

        def __enter__(self):
            return self

        def __exit__(self, *exc):
            return False

    class ChatCompletionsClient(_Inference):
        """azure.ai.inference.ChatCompletionsClient."""

        __slots__ = ()
        model_type = "chat-completion"

        @options()
        def complete(self, body=None, *, messages=None, stream=None, frequency_penalty=None, presence_penalty=None,
                     temperature=None, top_p=None, max_tokens=None, response_format=None, stop=None, tools=None,
                     tool_choice=None, seed=None, model=None, model_extras=None, **kwargs):
            if body is not None:
                messages, max_tokens = body.get("messages", messages), body.get("max_tokens", max_tokens)
                stream, tools = body.get("stream", stream), body.get("tools", tools)
            if stream or self._defaults.get("stream"):
                raise HttpResponseError(_NO_STREAM)
            if tools or self._defaults.get("tools"):
                raise HttpResponseError(_NO_TOOLS)
            try:
                context, last = _conversation(messages)
            except APIStatusError as err:
                raise managed.error(400, err.code, str(err)) from None
            reply = ask(self._address, context, last, max_tokens or self._defaults.get("max_tokens"))
            usage = reply["usage"]
            finish = "length" if reply["stop_reason"] == "max_tokens" else "stop"
            message = Answer(role="assistant", content=reply["text"], tool_calls=None)
            return Answer(id="chatcmpl-katta", model=model or self._defaults.get("model"),
                          choices=[Answer(index=0, finish_reason=finish, message=message)],
                          usage=Answer(prompt_tokens=usage["inputTokens"], completion_tokens=usage["outputTokens"],
                                       total_tokens=usage["totalTokens"]))

    class EmbeddingsClient(_Inference):
        """azure.ai.inference.EmbeddingsClient: refused, the part makes no embeddings."""

        __slots__ = ()
        model_type = "embeddings"

        @options()
        def embed(self, body=None, *, input=None, dimensions=None, encoding_format=None, input_type=None, model=None,
                  model_extras=None, **kwargs):
            raise HttpResponseError(_NO_EMBEDDINGS)

    class ImageEmbeddingsClient(EmbeddingsClient):
        """azure.ai.inference.ImageEmbeddingsClient: refused the same way."""

        __slots__ = ()
        model_type = "image-embeddings"

    class _Operations:
        """One group of the project client's operations (agents, indexes, ...)."""

        __slots__ = ("_refused",)

        def __init__(self):
            self._refused = None

        def _refuse(self, method, where, args, kwargs):
            return HttpResponseError(f"{method} is a management operation and is not run from code: {where}")

    class _Agents(_Operations):
        __slots__ = ()

        @options()
        def create_session(self, agent_name, body=None, *, version_indicator=None, agent_session_id=None, **kwargs):
            raise HttpResponseError(_NO_AGENTS)

        @options()
        def delete_session(self, agent_name, session_id, **kwargs):
            raise HttpResponseError(_NO_AGENTS)

        @options()
        def delete_session_file(self, agent_name, session_id, *, path=None, recursive=None, **kwargs):
            raise HttpResponseError(_NO_AGENTS)

        @options()
        def download_session_file(self, agent_name, session_id, *, path=None, **kwargs):
            raise HttpResponseError(_NO_AGENTS)

        @options()
        def get_session(self, agent_name, session_id, **kwargs):
            raise HttpResponseError(_NO_AGENTS)

        @options()
        def get_session_log_stream(self, agent_name, agent_version, session_id, **kwargs):
            raise HttpResponseError(_NO_AGENTS)

        @options()
        def list_session_files(self, agent_name, session_id, *, path=None, limit=None, order=None, before=None,
                               **kwargs):
            raise HttpResponseError(_NO_AGENTS)

        @options()
        def list_sessions(self, agent_name, *, limit=None, order=None, before=None, **kwargs):
            raise HttpResponseError(_NO_AGENTS)

        @options()
        def stop_session(self, agent_name, session_id, **kwargs):
            raise HttpResponseError(_NO_AGENTS)

        @options()
        def upload_session_file(self, agent_name, session_id, content=None, *, path=None, **kwargs):
            raise HttpResponseError(_NO_AGENTS)

    groups = {}
    for group, names in _PROJECT_MANAGEMENT.items():
        cls = groups[group] = _Agents if group == "agents" else type(group, (_Operations,), {"__slots__": ()})
        management(cls, names, _WHERE)

    class AIProjectClient:
        """azure.ai.projects.AIProjectClient: get_openai_client() is what a handler uses."""

        __slots__ = ("_address", *_PROJECT_MANAGEMENT)

        def __init__(self, endpoint, credential=None, *, allow_preview=False, **kwargs):
            self._address = endpoint
            for group, cls in groups.items():
                setattr(self, group, cls())

        @options()
        def get_openai_client(self, *, agent_name=None, **kwargs):
            if agent_name is not None:
                raise HttpResponseError(_NO_AGENTS)
            return OpenAI(base_url=self._address)

        def close(self):
            """Nothing is connected."""

        def __enter__(self):
            return self

        def __exit__(self, *exc):
            return False

    return {cls.__name__: cls for cls in (OpenAI, AzureOpenAI, ChatCompletionsClient, EmbeddingsClient,
                                          ImageEmbeddingsClient, AIProjectClient)}


PLAIN = (SystemMessage, UserMessage, AssistantMessage, DeveloperMessage, OpenAIError, APIError, APIConnectionError,
         APITimeoutError, APIStatusError, BadRequestError, NotFoundError, RateLimitError)
