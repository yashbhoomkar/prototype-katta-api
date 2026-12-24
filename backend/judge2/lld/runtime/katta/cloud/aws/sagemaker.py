"""boto3's `sagemaker-runtime` client over the model endpoint parts. `EndpointName` names the part; with one model
endpoint on the canvas any name means it. `invoke_endpoint` is the call `predict` of `ml_model("name")` makes, with a
JSON body: {"instances": [...]} or a list of instances.

Behaviour follows the Amazon SageMaker Runtime API Reference (docs.aws.amazon.com/sagemaker/latest/APIReference/), read
2026-12-24.
"""

import io
import json

from . import managed


def service(world):
    """The SageMaker runtime service of one world."""
    find, _, call = managed.road(world, "ml-model", "model", "ml_model", managed.named_or_only)

    def invoke_endpoint(client, params):
        found = find(params["EndpointName"])
        if found is None:
            raise managed.error("ValidationError", f"Endpoint {params['EndpointName']} not found.", "InvokeEndpoint")
        body = params["Body"]
        if hasattr(body, "read"):
            body = body.read()
        try:
            if params.get("ContentType", "application/json") != "application/json":
                raise ValueError
            data = json.loads(body)
            wrapped = isinstance(data, dict)
            instances = data["instances"] if wrapped else data
            if not isinstance(instances, list):
                raise ValueError
        except (ValueError, KeyError):
            raise managed.error("ModelError", "the simulated endpoint reads application/json: {\"instances\": [...]} "
                                "or a list", "InvokeEndpoint", 424) from None
        predictions = call(found[0], "predict", (instances,))["predictions"]
        out = {"predictions": predictions} if wrapped else predictions
        return {"Body": io.BytesIO(json.dumps(out).encode()), "ContentType": "application/json",
                "InvokedProductionVariant": "AllTraffic"}

    return managed.service("sagemaker-runtime", {"invoke_endpoint": invoke_endpoint}, "in the model's file (.yaml)",
                           why="only invoke_endpoint is simulated: no asynchronous or streamed inference")


def features(world):
    """`sagemaker-featurestore-runtime`."""
    return managed.service("sagemaker-featurestore-runtime", {}, "in the model's file (.yaml)",
                           why="the feature store is not simulated: keep features in a key-value store part")


def control(world):
    """`sagemaker`: the management client."""
    return managed.service("sagemaker", {}, "in the model's file (.yaml)",
                           why="a model endpoint is the ml-model part and its answers are in its file (.yaml)")
