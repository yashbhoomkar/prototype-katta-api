"""The model endpoint simulator: `predict` and `generate` whose answers come from the part's file, with the time and the
token quota a hosted model has.

The file is `<name>.yaml`, and may be empty:
    answers:                      # generate: the first whose `contains` is in the prompt, ignoring case
      - {contains: refund, text: Refunds take five days.}
    default_answer: I do not know.
    predictions:                  # predict: the first whose `input` equals the instance
      - {input: {age: 30}, output: 0.2}
    default_prediction: 0.5
    tokens_per_minute: 2000000    # only lower than the provider allows
    requests_per_minute: 20000

Answers are fixed by the file: nothing is learnt or random. A token is counted as 4 characters, an estimate.
"""

import json

from ..errors import ReadTimeoutError
from .base import PartConfigError, config_line
from .managed import ManagedPart, refusal, settings
from .registry import register

_KEYS = {"answers", "default_answer", "predictions", "default_prediction", "tokens_per_minute", "requests_per_minute"}
# Why 60 s: botocore's default read timeout, the same as ManagedPart uses before the answer is made
_TIMEOUT_US = 60_000_000


def _tokens(text, per_token):
    return max(1, -(-len(text) // per_token))


@register("ml-model")
class MlModelPart(ManagedPart):
    def __init__(self, name, spec, env):
        self._lat = lat = env.latency
        super().__init__(name, env, lat["first_token_ms"])
        config = settings(spec, _KEYS)
        # Why by component: Bedrock takes input plus max_tokens from the quota when a request starts
        self._reserves = spec.get("component") == "aws.bedrock"
        lines = spec.get("lines")
        for key, most in (("tokens_per_minute", lat["tokens_per_min"]), ("requests_per_minute", lat["requests_per_min"])):
            value = config.get(key, most)
            if type(value) is not int or not 1 <= value <= most:
                raise PartConfigError(f"{key} is a whole number from 1 to {most}", config_line(lines, key))
            setattr(self, "_" + key, value)
        self._answers = self._rules(config, "answers", ("contains", "text"), lines)
        if not all(isinstance(a["contains"], str) and isinstance(a["text"], str) for a in self._answers):
            raise PartConfigError("answers: `contains` and `text` are text", config_line(lines, "answers"))
        self._predictions = self._rules(config, "predictions", ("input", "output"), lines)
        self._default_answer = str(config.get("default_answer", "OK"))
        self._default_prediction = config.get("default_prediction", 0)
        self._minute, self._used, self._asked = None, 0, 0
        self._stats = {"requests": 0, "tokens": 0, "throttled": 0}

    @staticmethod
    def _rules(config, key, fields, lines):
        rules = config.get(key) or []
        if not isinstance(rules, list) or not all(isinstance(r, dict) and set(r) == set(fields) for r in rules):
            raise PartConfigError(f"{key} is a list of {{{fields[0]}: ..., {fields[1]}: ...}}", config_line(lines, key))
        return rules

    def handle(self, request, ctx):
        ctx.operation = request.op
        self._open(ctx)
        return getattr(self, "_do_" + request.op)(ctx, *request.args)

    def _spend(self, ctx, tokens_in, tokens_out, op, reserve=0):
        """One request against the minute's two quotas, and the time the answer takes. Why checked before anything is
        counted: a refused request costs no quota."""
        minute = self._clock.now_ms // 60_000
        if minute != self._minute:
            self._minute, self._used, self._asked = minute, 0, 0
        total = tokens_in + tokens_out
        # Why the larger of the two only for the check: what is not used comes back when the answer ends
        if self._asked + 1 > self._requests_per_minute or \
                self._used + tokens_in + max(tokens_out, reserve) > self._tokens_per_minute:
            self._stats["throttled"] += 1
            raise refusal("ThrottlingException", "Rate limit is exceeded. Try again later.", op, 429)
        ctx.latency_us += tokens_out * round(self._lat["ms_per_output_token"] * 1000)
        if ctx.latency_us > _TIMEOUT_US:
            ctx.latency_us = _TIMEOUT_US
            raise ReadTimeoutError(f"https://{self.name}.amazonaws.com")
        self._asked, self._used = self._asked + 1, self._used + total
        self._stats["requests"] += 1
        self._stats["tokens"] += total
        ctx.units = total   # the meter: a token is the unit of work

    def _do_generate(self, ctx, prompt, max_tokens):
        low = prompt.lower()
        text = next((a["text"] for a in self._answers if a["contains"].lower() in low), self._default_answer)
        per = self._lat["chars_per_token"]
        cut = max_tokens is not None and _tokens(text, per) > max_tokens
        if cut:
            text = text[:max_tokens * per]
        tokens_in, tokens_out = _tokens(prompt, per), _tokens(text, per)
        self._spend(ctx, tokens_in, tokens_out, "Generate", max_tokens or 0 if self._reserves else 0)
        return {"text": text, "stop_reason": "max_tokens" if cut else "end_turn",
                "usage": {"inputTokens": tokens_in, "outputTokens": tokens_out, "totalTokens": tokens_in + tokens_out}}

    def _do_predict(self, ctx, instances):
        out = [next((p["output"] for p in self._predictions if p["input"] == one), self._default_prediction)
               for one in instances]
        per = self._lat["chars_per_token"]
        self._spend(ctx, sum(_tokens(json.dumps(one, sort_keys=True), per) for one in instances), 0, "Predict")
        return {"predictions": json.loads(json.dumps(out))}

    def flush(self):
        pass   # Why nothing: the answers come from the file

    def snapshot(self):
        return {"requests": self._stats["requests"], "tokens": self._stats["tokens"]}

    def sizes(self):
        return {"rules": len(self._answers) + len(self._predictions)}

    def stats(self):
        return dict(self._stats)
