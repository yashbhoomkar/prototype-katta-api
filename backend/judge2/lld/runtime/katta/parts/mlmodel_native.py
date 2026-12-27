"""What the model endpoint does only for boto3's Bedrock client (cloud/aws/bedrock.py): a conversation, whose answer is
chosen by its last message and whose tokens are counted over all of it. Why apart from mlmodel.py: `generate` takes one
prompt.
"""

from .managed import extends
from .mlmodel import MlModelPart


@extends(MlModelPart)
class MlModelNative:
    """Added to MlModelPart; uses its answers and quota."""

    def _do_count_tokens(self, ctx, text):
        """The tokens of a text, by the part's own estimate; counting spends no quota."""
        return {"total": max(1, -(-len(text) // self._lat["chars_per_token"]))}

    def _do_converse(self, ctx, context, last, max_tokens):
        """`context`: every earlier text (the system prompt and turns); `last`: the newest message."""
        low = last.lower()
        text = next((a["text"] for a in self._answers if a["contains"].lower() in low), self._default_answer)
        per = self._lat["chars_per_token"]
        cut = max_tokens is not None and -(-len(text) // per) > max_tokens
        if cut:
            text = text[:max_tokens * per]
        tokens_in = max(1, -(-(len(context) + len(last)) // per))
        tokens_out = max(1, -(-len(text) // per))
        self._spend(ctx, tokens_in, tokens_out, "Converse", max_tokens or 0 if self._reserves else 0)
        return {"text": text, "stop_reason": "max_tokens" if cut else "end_turn",
                "usage": {"inputTokens": tokens_in, "outputTokens": tokens_out, "totalTokens": tokens_in + tokens_out}}
