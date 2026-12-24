"""`ml_model(name)`: the reader's client of a model endpoint: `generate` for text and `predict` for scores."""

from .managed import factory, plain, text
from ..parts.managed import refusal


class ModelClient:
    __slots__ = ("_call",)

    def __init__(self, call):
        self._call = call

    def generate(self, prompt, max_tokens=None):
        if max_tokens is not None and (type(max_tokens) is not int or max_tokens < 1):
            raise refusal("ValidationException", "max_tokens must be a whole number, 1 or more", "Generate")
        return self._call("generate", text(prompt, "Generate", "prompt"), max_tokens)

    def predict(self, instances):
        if not isinstance(instances, (list, tuple)) or not instances:
            raise refusal("ValidationException", "instances must be a non-empty list", "Predict")
        return self._call("predict", plain(instances, "Predict", "instances"))


def make_ml_client(world):
    return factory(world, "ml-model", "ml_model", ModelClient)
