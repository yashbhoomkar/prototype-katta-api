"""`from katta.gcp import genai`: the Google Gen AI SDK (google-genai 2.34), which Google's Gemini docs on Vertex AI
lead with, and `aiplatform_v1.PredictionServiceClient` (google-cloud-aiplatform 2.13), over the model endpoint parts.
A model or endpoint that is a part's name picks that part; with one model endpoint on the canvas every name means it.

The answer is the one the part's file gives for a word of the last message; nothing is generated. One question with no
history or system instruction is the call `ml_model("name").generate` makes, so state, cost and time are the same
through both. Embeddings, tools, images, files, batches and caches are refused in words; a genai stream is the one answer cut up.
"""

import enum
import inspect

from ...parts import mlmodel_native  # noqa: F401  (adds conversations and token counts to the part)
from .. import common as shared
from . import common, errors, managed

_WHERE = "a model is the model endpoint part; its answers and quota are in the part's file (.yaml)"
_NO_STREAM = "streaming is not simulated here: the answer is made in one piece; use generate_content"
# Why these: Gemini's documented context window and maximum output tokens; a request past either is a 400
_INPUT_TOKENS_MAX, _OUTPUT_TOKENS_MAX = 1_048_576, 65_536
# Why 4: Google's own estimate, "a token is approximately four characters", which the part counts with too
_CHARS_PER_TOKEN = 4
# Why small: a stream must arrive in more than one chunk, or code that keeps only the last one would pass
_CHUNK_CHARS = 16
_NO_EMBEDDINGS = "the model endpoint makes no embeddings: put the vectors in your data and search them with vector()"
_NO_TOOLS = "tools and function calls are not simulated: the answers are the text of the model's file"


class FinishReason(str, enum.Enum):
    """types.FinishReason."""

    STOP, MAX_TOKENS = "STOP", "MAX_TOKENS"


# Why these: the message classes the text samples build and read
Part = managed.proto("Part", "text function_call function_response inline_data file_data thought")
Part.from_text = classmethod(lambda cls, *, text: cls(text=text))
Content = managed.proto("Content", "parts* role")
UserContent = managed.proto("UserContent", "parts* role")
ModelContent = managed.proto("ModelContent", "parts* role")
GenerateContentConfig = managed.proto(
    "GenerateContentConfig", "system_instruction temperature top_p top_k candidate_count max_output_tokens "
    "stop_sequences response_mime_type response_schema safety_settings thinking_config tools tool_config "
    "presence_penalty frequency_penalty seed labels http_options response_modalities")
ThinkingConfig = managed.proto("ThinkingConfig", "thinking_budget thinking_level include_thoughts")
SafetySetting = managed.proto("SafetySetting", "category threshold method")
UsageMetadata = managed.proto("UsageMetadata", "prompt_token_count candidates_token_count total_token_count "
                              "thoughts_token_count cached_content_token_count")
Candidate = managed.proto("Candidate", "content finish_reason index safety_ratings citation_metadata")
CountTokensResponse = managed.proto("CountTokensResponse", "total_tokens cached_content_token_count")
TYPES = (FinishReason, Part, Content, UserContent, ModelContent, GenerateContentConfig, ThinkingConfig, SafetySetting,
         UsageMetadata, Candidate, CountTokensResponse)


class GenerateContentResponse:
    """types.GenerateContentResponse."""

    def __init__(self, candidates, usage_metadata=None, model_version=None):
        self.candidates, self.usage_metadata, self.model_version = candidates, usage_metadata, model_version

    @property
    def text(self):
        return "".join(p.text or "" for p in self.candidates[0].content.parts) if self.candidates else None


class APIError(Exception):
    """google.genai.errors.APIError."""

    def __init__(self, code, response_json, response=None):
        error = response_json.get("error", response_json)
        self.code, self.status, self.message = code, error.get("status"), error.get("message")
        self.details, self.response = response_json, response
        super().__init__(f"{code} {self.status}. {response_json}")


class ClientError(APIError):
    """A 4xx answer."""


class ServerError(APIError):
    """A 5xx answer."""


_STATUS = {400: "INVALID_ARGUMENT", 404: "NOT_FOUND", 429: "RESOURCE_EXHAUSTED", 503: "UNAVAILABLE",
           504: "DEADLINE_EXCEEDED"}


def _genai_error(err):
    """A Google API error as the Gen AI SDK raises it."""
    code = err.code or 500
    body = {"error": {"code": code, "message": err.message, "status": _STATUS.get(code, "INTERNAL")}}
    return (ServerError if code >= 500 else ClientError)(code, body)


def _texts(content):
    """[(role, text)] of the `contents` forms the SDK takes: text, a part, a content, a dict, or a list of them."""
    if content is None:
        return []
    if isinstance(content, str):
        return [("user", content)]
    if isinstance(content, dict):
        content = Content(content) if "parts" in content else Part(content)
    if isinstance(content, Part):
        if content.text is None:
            raise errors.InvalidArgument(_NO_TOOLS + "; only text parts are read")
        return [("user", content.text)]
    if isinstance(content, (Content, UserContent, ModelContent)):
        role = content.role or ("model" if isinstance(content, ModelContent) else "user")
        return [(role, "".join(text for part in content.parts for _, text in _texts(part)))]
    out = []
    for one in content:
        turns = _texts(one)
        # Why joined: a list of loose strings and parts is one message
        if not isinstance(one, (Content, UserContent, ModelContent)) and not (isinstance(one, dict) and "parts" in one) \
                and out and out[-1][0] == "user":
            out[-1] = ("user", out[-1][1] + turns[0][1])
        else:
            out += turns
    return out


def _refused(cls, specs, why, error):
    """Operations that exist with the SDK's arguments and say why they are not simulated."""
    for spec in specs.split(";"):
        name, *fields = spec.split()

        def method(self, *args, **kwargs):
            raise error(errors.FailedPrecondition(why))

        method.__signature__ = inspect.Signature(
            [inspect.Parameter(n, inspect.Parameter.POSITIONAL_OR_KEYWORD, default=None) for n in ["self", *fields]])
        method.__name__ = name
        setattr(cls, name, method)


def build(world):
    """{name: module} of `genai` and the prediction client of `aiplatform_v1` for this world."""
    find, parts, call = managed.road(world, "ml-model", "model", "ml_model")

    def part_for(model):
        found = find(str(model).rsplit("/", 1)[-1])
        if found is None:
            raise errors.NotFound(f"Publisher Model `{model}` was not found (a model is named after its model endpoint "
                                  "part)")
        return found

    def answer(model, turns, system, max_tokens):
        """One request for the next turn of a conversation."""
        if not turns:
            raise errors.InvalidArgument("contents are required")
        part = part_for(model)
        context = [text for _, text in [*_texts(system), *turns[:-1]]]
        last = turns[-1][1]
        if not last:
            raise errors.InvalidArgument("empty text")
        if max_tokens is not None and not 1 <= max_tokens <= _OUTPUT_TOKENS_MAX:
            raise errors.InvalidArgument(f"max_output_tokens must be from 1 to {_OUTPUT_TOKENS_MAX}")
        if (sum(map(len, context)) + len(last)) > _INPUT_TOKENS_MAX * _CHARS_PER_TOKEN:
            raise errors.InvalidArgument(f"the input token count exceeds the maximum of {_INPUT_TOKENS_MAX}")
        if context:
            return call(part, "converse", ("".join(context), last, max_tokens))
        return call(part, "generate", (last, max_tokens))

    def response(model, reply):
        usage = reply["usage"]
        content = Content(role="model", parts=[Part(text=reply["text"])])
        reason = FinishReason.MAX_TOKENS if reply["stop_reason"] == "max_tokens" else FinishReason.STOP
        return GenerateContentResponse(
            [Candidate(content=content, finish_reason=reason, index=0)],
            UsageMetadata(prompt_token_count=usage["inputTokens"], candidates_token_count=usage["outputTokens"],
                          total_token_count=usage["totalTokens"]), str(model).rsplit("/", 1)[-1])

    def settings(config):
        """(system instruction, max output tokens) of a GenerateContentConfig or its dict."""
        if config is None:
            return None, None
        if isinstance(config, dict):
            config = GenerateContentConfig(config)
        if config.tools:
            raise errors.InvalidArgument(_NO_TOOLS)
        if config.response_mime_type not in (None, "text/plain") or config.response_schema is not None:
            raise errors.InvalidArgument("structured output is not simulated: write the JSON as the answer's text in "
                                         "the model's file and parse response.text")
        return config.system_instruction, config.max_output_tokens

    def generate(model, turns, config):
        try:
            system, max_tokens = settings(config)
            return response(model, answer(model, turns, system, max_tokens))
        except errors.GoogleAPICallError as err:
            raise _genai_error(err) from None

    # Why the whole answer first: quota, cost and errors are those of one request; only its text arrives in pieces
    def chunks(reply):
        text, last = reply.text, reply.candidates[0]
        pieces = [text[i:i + _CHUNK_CHARS] for i in range(0, len(text), _CHUNK_CHARS)] or [""]
        for n, piece in enumerate(pieces, 1):
            done = n == len(pieces)
            yield GenerateContentResponse(
                [Candidate(content=Content(role="model", parts=[Part(text=piece)]), index=0,
                           finish_reason=last.finish_reason if done else None)],
                reply.usage_metadata if done else None, reply.model_version)

    class Models:
        """client.models."""

        # Why a generator: the SDK sends the request when the first chunk is asked for, so errors come from the loop
        def generate_content_stream(self, *, model, contents, config=None):
            yield from chunks(generate(model, _texts(contents), config))

        def generate_content(self, *, model, contents, config=None):
            return generate(model, _texts(contents), config)

        def count_tokens(self, *, model, contents, config=None):
            try:
                text = "".join(text for _, text in _texts(contents))
                if not text:
                    raise errors.InvalidArgument("contents are required")
                return CountTokensResponse(total_tokens=call(part_for(model), "count_tokens", (text,))["total"])
            except errors.GoogleAPICallError as err:
                raise _genai_error(err) from None

    class Chat:
        """One chat: its history is kept here and sent with each message, as the SDK does."""

        def __init__(self, model, config=None, history=None):
            self._model, self._config = model, config
            self._history = [Content(role=role, parts=[Part(text=text)]) for role, text in _texts(history)]

        def send_message(self, message, config=None):
            turns = _texts(self._history) + _texts(message)
            reply = generate(self._model, turns, config or self._config)
            self.record_history(Content(role="user", parts=[Part(text=turns[-1][1])]), [reply.candidates[0].content],
                                True)
            return reply

        # Why through send_message: the history and cost must be those of the unstreamed call
        def send_message_stream(self, message, config=None):
            yield from chunks(self.send_message(message, config))

        def get_history(self, curated=False):
            return list(self._history)

        def record_history(self, user_input, model_output, is_valid=True):
            self._history += [user_input, *model_output]

    class Chats:
        """client.chats."""

        def create(self, *, model, config=None, history=None):
            return Chat(model, config, history)

    class Batches:
        """client.batches: refused."""

    class Caches:
        """client.caches: refused."""

    class Files:
        """client.files: refused."""

    class Tunings:
        """client.tunings: set up outside a handler."""

    _refused(Models, "embed_content model contents config", _NO_EMBEDDINGS, _genai_error)
    _refused(Models, "compute_tokens model contents config;edit_image model prompt reference_images config;"
             "generate_images model prompt config;generate_videos model prompt image video source config;"
             "recontext_image model source config;segment_image model source config;"
             "upscale_image model image upscale_factor config", "images, videos and token pieces are not simulated",
             _genai_error)
    _refused(Batches, "cancel name config;create model src config;delete name config;get name config;list config",
             "batch jobs are not simulated", _genai_error)
    _refused(Caches, "get name config;list config", "context caches are not simulated", _genai_error)
    _refused(Files, "delete name config;download file destination config;get name config;list config;"
             "register_files auth uris config;upload file config", "uploaded files are not simulated", _genai_error)

    def manage(cls, names):
        for name in names.split():
            def refused(self, *args, _name=name, **kwargs):
                raise ClientError(400, {"error": {"code": 400, "status": "FAILED_PRECONDITION", "message": str(
                    common.refusal(_name, _WHERE, None, False).message)}})

            setattr(cls, name, refused)

    manage(Models, "delete get list update")
    manage(Caches, "create delete update")
    manage(Batches, "create_embeddings")
    manage(Tunings, "cancel get list tune validate_reward")

    class Client:
        """genai.Client: any project, location or key is accepted."""

        def __init__(self, *, enterprise=None, vertexai=None, api_key=None, credentials=None, project=None,
                     location=None, debug_config=None, http_options=None):
            self.vertexai = bool(vertexai or enterprise)
            self.models, self.chats, self.batches = Models(), Chats(), Batches()
            self.caches, self.files, self.tunings = Caches(), Files(), Tunings()

        def close(self):
            """Nothing is connected."""

        def __enter__(self):
            return self

        def __exit__(self, *exc):
            return False

    # ---- aiplatform_v1.PredictionServiceClient ---------------------------------------------------------------------
    PredictResponse = managed.proto("PredictResponse", "predictions* deployed_model_id model model_version_id "
                                    "model_display_name metadata")

    def predict(self, args):
        endpoint = str(managed.need(args, "endpoint"))
        instances = args.get("instances")
        if not instances:
            raise errors.InvalidArgument("instances must be a non-empty list")
        reply = call(part_for(endpoint), "predict", ([_plain(i) for i in instances],))
        return PredictResponse(predictions=reply["predictions"], deployed_model_id=endpoint.rsplit("/", 1)[-1])

    def generate_content(self, args):
        if args.get("tools") or args.get("cached_content"):
            raise errors.InvalidArgument(_NO_TOOLS)
        config = args.get("generation_config") or {}
        config = config if isinstance(config, dict) else config.as_dict()
        model = managed.need(args, "model")
        return response(model, answer(model, _texts(args.get("contents")), args.get("system_instruction"),
                                      config.get("max_output_tokens")))

    class PredictionServiceClient(managed.Client):
        """aiplatform_v1.PredictionServiceClient."""

        __slots__ = ()

        endpoint_path = staticmethod(lambda project, location, endpoint:
                                     f"projects/{project}/locations/{location}/endpoints/{endpoint}")

    managed.methods(PredictionServiceClient, {
        "predict": ("endpoint instances parameters ~labels", predict),
        "generate_content": ("model contents ~system_instruction ~cached_content ~tools ~tool_config ~labels ~safety_settings ~model_armor_config ~generation_config", generate_content)})

    def unsimulated(why):
        def run(self, args):
            raise errors.FailedPrecondition(why)

        return run

    stream = "model contents ~system_instruction ~cached_content ~tools ~tool_config ~labels ~safety_settings " \
             "~model_armor_config ~generation_config"
    raw = "only predict and generate_content are simulated"
    managed.methods(PredictionServiceClient, {
        "stream_generate_content": (stream, unsimulated(_NO_STREAM)),
        "embed_content": ("model content ~title ~task_type ~output_dimensionality ~auto_truncate ~embed_content_config",
                          unsimulated(_NO_EMBEDDINGS)),
        "explain": ("endpoint instances parameters ~explanation_spec_override deployed_model_id",
                    unsimulated("explanations are not simulated")),
        "direct_predict": ("~endpoint ~inputs ~parameters", unsimulated(raw)),
        "direct_raw_predict": ("~endpoint ~method_name ~input", unsimulated(raw)),
        "raw_predict": ("endpoint http_body", unsimulated(raw)),
        "stream_raw_predict": ("endpoint http_body", unsimulated(_NO_STREAM)),
        "server_streaming_predict": ("~endpoint ~inputs ~parameters", unsimulated(_NO_STREAM)),
        "stream_direct_predict": ("requests", unsimulated(_NO_STREAM)),
        "stream_direct_raw_predict": ("requests", unsimulated(_NO_STREAM)),
        "streaming_predict": ("requests", unsimulated(_NO_STREAM)),
        "streaming_raw_predict": ("requests", unsimulated(_NO_STREAM))})
    shared.management(PredictionServiceClient, "cancel_operation delete_operation get_iam_policy get_location "
                      "get_operation list_locations list_operations set_iam_policy test_iam_permissions wait_operation",
                      _WHERE)

    types = common.namespace("types", {cls.__name__: cls for cls in (*TYPES, GenerateContentResponse)})
    genai_errors = common.namespace("errors", {cls.__name__: cls for cls in (APIError, ClientError, ServerError)})
    genai = common.namespace("genai", {"Client": Client, "types": types, "errors": genai_errors})
    return {"genai": genai, "aiplatform_v1": common.namespace("aiplatform_v1", {
        "PredictionServiceClient": PredictionServiceClient})}


def _plain(value):
    """A copy of an instance's JSON data: the part keeps nothing of the reader's."""
    if value is None or type(value) in (str, int, float, bool):
        return value
    if isinstance(value, dict):
        return {str(k): _plain(v) for k, v in value.items()}
    if isinstance(value, (list, tuple)):
        return [_plain(v) for v in value]
    raise errors.InvalidArgument(f"instances must be JSON data, not {type(value).__name__}")
