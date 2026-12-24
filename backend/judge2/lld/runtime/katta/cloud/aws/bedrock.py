"""boto3's `bedrock-runtime` client over the model endpoint parts: `converse`, and `invoke_model` with the request
bodies of Anthropic, Amazon (Titan and Nova) and Meta models. `modelId` names the part; with one model endpoint on the
canvas any id means it.

The answer is the one the part's file gives for a word of the last message; nothing is generated. Streaming calls are
refused: the answer is made in one piece, so the time to the first token would be wrong. Behaviour follows the Amazon
Bedrock API Reference and User Guide (docs.aws.amazon.com/bedrock/), read 2026-12-24.
"""

import io
import json

from ...parts import mlmodel_native  # noqa: F401  (adds what only boto3 calls to the part)
from . import managed

_STREAM = "streaming is not simulated: the answer is made in one piece; use converse or invoke_model"
_DECLARED = "a model endpoint is the ml-model part and its answers are in its file (.yaml)"


def _texts(content, op):
    """The text of a message's content, a string or a list of blocks."""
    if isinstance(content, str):
        return content
    out = []
    for block in content:
        if "text" not in block:
            raise managed.error("ValidationException", "only text content is simulated: no images, documents or "
                                "tool use", op)
        out.append(block["text"])
    return "\n".join(out)


def _conversation(system, messages, op):
    """(every earlier text, the last message) of a system prompt and turns."""
    if not messages:
        raise managed.error("ValidationException", "A conversation must have at least one message.", op)
    if messages[0].get("role") != "user":
        raise managed.error("ValidationException", "A conversation must start with a user message.", op)
    texts = [_texts(m.get("content") or [], op) for m in messages]
    head = [_texts(system, op)] if system else []
    return "\n".join(head + texts[:-1]), texts[-1]


def service(world):
    """The Bedrock runtime service of one world."""
    find, _, call = managed.road(world, "ml-model", "model", "ml_model", managed.named_or_only)

    def answer(model_id, context, last, max_tokens, op):
        found = find(model_id)
        if found is None:
            raise managed.error("ResourceNotFoundException", f"Could not resolve the foundation model {model_id}.", op,
                                404)
        return call(found[0], "converse", (context, last, max_tokens))

    def converse(client, params):
        if "toolConfig" in params or "guardrailConfig" in params:
            raise managed.error("ValidationException", "tools and guardrails are not simulated", "Converse")
        context, last = _conversation(params.get("system"), params.get("messages"), "Converse")
        config = params.get("inferenceConfig") or {}
        if config.get("stopSequences"):
            raise managed.error("ValidationException", "stop sequences are not simulated", "Converse")
        got = answer(params["modelId"], context, last, config.get("maxTokens"), "Converse")
        return {"output": {"message": {"role": "assistant", "content": [{"text": got["text"]}]}},
                "stopReason": got["stop_reason"], "usage": got["usage"], "metrics": {"latencyMs": 0}}

    def invoke_model(client, params):
        model_id, op = params["modelId"], "InvokeModel"
        try:
            body = json.loads(params.get("body") or b"")
            if not isinstance(body, dict):
                raise ValueError
        except (ValueError, TypeError):
            raise managed.error("ValidationException", "Malformed input request: body is a JSON object", op) from None
        if "messages" in body:
            nova = "max_tokens" not in body
            context, last = _conversation(body.get("system"), body["messages"], op)
            most = (body.get("inferenceConfig") or {}).get("maxTokens") if nova else body["max_tokens"]
        elif "inputText" in body:
            if "textGenerationConfig" not in body and "embed" in model_id:
                raise managed.error("ValidationException", "embeddings are not simulated", op)
            context, last = "", body["inputText"]
            most = (body.get("textGenerationConfig") or {}).get("maxTokenCount")
        elif "prompt" in body:
            context, last, most = "", body["prompt"], body.get("max_gen_len") or body.get("max_tokens")
        else:
            raise managed.error("ValidationException", "Malformed input request: the body has messages (Anthropic, "
                                "Nova), inputText (Titan) or prompt (Llama)", op)
        got = answer(model_id, context, last, most, op)
        text, reason, used = got["text"], got["stop_reason"], got["usage"]
        if "messages" in body and "max_tokens" in body:
            out = {"id": "msg_simulated", "type": "message", "role": "assistant", "model": model_id,
                   "content": [{"type": "text", "text": text}], "stop_reason": reason,
                   "usage": {"input_tokens": used["inputTokens"], "output_tokens": used["outputTokens"]}}
        elif "messages" in body:
            out = {"output": {"message": {"role": "assistant", "content": [{"text": text}]}}, "stopReason": reason,
                   "usage": used}
        elif "inputText" in body:
            out = {"inputTextTokenCount": used["inputTokens"],
                   "results": [{"outputText": text, "tokenCount": used["outputTokens"],
                                "completionReason": "LENGTH" if reason == "max_tokens" else "FINISH"}]}
        else:
            out = {"generation": text, "prompt_token_count": used["inputTokens"],
                   "generation_token_count": used["outputTokens"],
                   "stop_reason": "length" if reason == "max_tokens" else "stop"}
        return {"body": io.BytesIO(json.dumps(out).encode()), "contentType": "application/json"}

    return managed.service(
        "bedrock-runtime", {"converse": converse, "invoke_model": invoke_model}, "in the model's file (.yaml)",
        why="guardrails, asynchronous and two-way calls and token counting are not simulated",
        special={"converse_stream": _STREAM, "invoke_model_with_response_stream": _STREAM})


def control(world):
    """`bedrock`: the management client."""
    return managed.service("bedrock", {}, "in the model's file (.yaml)", why=_DECLARED)


def agents(world):
    """`bedrock-agent`: prompts and knowledge bases."""
    return managed.service("bedrock-agent", {}, "in the model's file (.yaml)",
                           why="agents, prompt management and knowledge bases are not simulated")


def agent_runtime(world):
    """`bedrock-agent-runtime`: running agents, flows and retrieval."""
    return managed.service("bedrock-agent-runtime", {}, "in the model's file (.yaml)",
                           why="agents, flows, sessions and knowledge bases are not simulated: call the model with "
                               "bedrock-runtime and search with the search or vector part")
