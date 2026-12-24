"""`from katta.aws import ...`: boto3 over the simulated parts, bound to one world.

Why one build function: clients need the world's road to its parts; everything else is the same object everywhere. The
names are also in sandbox/rules.py (CLOUD_MODULES), for the check before anything runs; a test compares.

A service is added by writing `<name>.py` with `service(world) -> engine.Service`, naming that in SERVICES, its
operations in scripts/cloud-ops/shapes_aws.py and itself in FINISHED.
"""

from types import SimpleNamespace

from ...parts.kv_conditions import Key
from . import cloudfront, dynamodb, errors, events, kinesis, lambda_api, lambda_host, s3, s3_transfer, scheduler, sns, sqs
from . import kms, secretsmanager, analytics, s3vectors, timestream, email, cloudwatch, bedrock, sagemaker, cognito, stepfunctions
from .config import Config
from .types import Attr, Binary, TypeDeserializer, TypeSerializer

# Why named here: the coverage test holds every operation of these services' lists (cloud/ops/aws.json) to the clients
FINISHED = ("aws.s3", "aws.dynamodb", "aws.sqs", "aws.sns", "aws.lambda", "aws.eventbridge",
            "aws.eventbridge-scheduler", "aws.kinesis-data-streams", "aws.cloudfront",
            "aws.secrets-manager", "aws.kms", "aws.athena", "aws.redshift", "aws.s3-vectors", "aws.data-firehose", "aws.timestream", "aws.ses", "aws.end-user-messaging", "aws.cloudwatch", "aws.x-ray", "aws.bedrock", "aws.sagemaker-ai", "aws.cognito", "aws.step-functions")
# Why: boto3's service name -> what makes its answer for one world
SERVICES = {"dynamodb": dynamodb.service, "dynamodbstreams": dynamodb.streams, "s3": s3.service, "sqs": sqs.service, "sns": sns.service,
            "lambda": lambda_api.service, "events": events.service,
            "scheduler": scheduler.service, "kinesis": kinesis.service,
            "cloudfront": cloudfront.service, "secretsmanager": secretsmanager.service, "kms": kms.service, "athena": analytics.athena, "redshift-data": analytics.redshift_data, "redshift": analytics.redshift, "s3vectors": s3vectors.service, "firehose": s3vectors.firehose, "timestream-write": timestream.service, "timestream-query": timestream.query, "sesv2": email.sesv2, "ses": email.ses, "pinpoint-sms-voice-v2": email.sms, "pinpoint": email.pinpoint, "socialmessaging": email.social, "cloudwatch": cloudwatch.service, "logs": cloudwatch.logs, "xray": cloudwatch.xray, "bedrock-runtime": bedrock.service, "bedrock": bedrock.control, "bedrock-agent": bedrock.agents, "bedrock-agent-runtime": bedrock.agent_runtime, "sagemaker-runtime": sagemaker.service, "sagemaker-featurestore-runtime": sagemaker.features, "sagemaker": sagemaker.control, "cognito-idp": cognito.service, "cognito-identity": cognito.identity_pools, "stepfunctions": stepfunctions.service}


def build(world):
    """{name: object} of `katta.aws` for this world."""
    world.function_host = world.lambda_host = lambda_host.Host(world, world.function_host)
    sleep = world.sandbox.facade_attr("time", "sleep")
    botocore_errors = SimpleNamespace(**{cls.__name__: cls for cls in errors.ALL},
                                      ConnectionError=errors.EndpointConnectionError)
    services = {}

    # Why lazy: a design that uses one service builds only that one
    def service(name):
        found = services.get(name)
        if found is None:
            make = SERVICES.get(name)
            if make is None:
                raise errors.UnknownServiceError(f"Unknown service: {name!r}. This simulation has: "
                                                 f"{', '.join(sorted(SERVICES))}")
            found = services[name] = make(world)
        return found

    class Session:
        """boto3.session.Session. Credentials and profiles are accepted and never read."""

        def __init__(self, aws_access_key_id=None, aws_secret_access_key=None, aws_session_token=None,
                     region_name=None, botocore_session=None, profile_name=None, aws_account_id=None):
            # Why us-east-1: at work the environment names a region; here every part is in one
            self.region_name = region_name or "us-east-1"
            self.profile_name = profile_name or "default"

        def client(self, service_name, region_name=None, api_version=None, use_ssl=True, verify=None,
                   endpoint_url=None, aws_access_key_id=None, aws_secret_access_key=None, aws_session_token=None,
                   config=None, aws_account_id=None):
            made = service(service_name)
            region = region_name or (config.region_name if config else None) or self.region_name
            cls = made.client_class(botocore_errors, sleep)
            return cls(made.meta(region, config or Config(), endpoint_url))

        def resource(self, service_name, region_name=None, api_version=None, use_ssl=True, verify=None,
                     endpoint_url=None, aws_access_key_id=None, aws_secret_access_key=None, aws_session_token=None,
                     config=None, aws_account_id=None):
            made = service(service_name)
            if made.resource is None:
                raise errors.UnknownServiceError(f"The '{service_name}' resource does not exist. The available "
                                                 "resources are: " + ", ".join(sorted(SERVICES)))
            return made.resource(self.client(service_name, region_name, endpoint_url=endpoint_url, config=config))

        def get_available_services(self):
            return sorted(SERVICES)

    default = []

    def setup_default_session(**kwargs):
        default[:] = [Session(**kwargs)]

    def session_():
        if not default:
            setup_default_session()
        return default[0]

    def client(service_name, *args, **kwargs):
        return session_().client(service_name, *args, **kwargs)

    def resource(service_name, *args, **kwargs):
        return session_().resource(service_name, *args, **kwargs)

    transfer = SimpleNamespace(TransferConfig=s3_transfer.TransferConfig)
    boto3 = SimpleNamespace(
        client=client, resource=resource, Session=Session, setup_default_session=setup_default_session,
        session=SimpleNamespace(Session=Session, Config=Config), s3=SimpleNamespace(transfer=transfer),
        dynamodb=SimpleNamespace(conditions=SimpleNamespace(Key=Key, Attr=Attr),
                                 types=SimpleNamespace(Binary=Binary, TypeSerializer=TypeSerializer,
                                                       TypeDeserializer=TypeDeserializer)))
    botocore = SimpleNamespace(exceptions=botocore_errors, config=SimpleNamespace(Config=Config),
                               client=SimpleNamespace(Config=Config))
    return {"boto3": boto3, "botocore": botocore, "Config": Config, "Key": Key, "Attr": Attr, "Binary": Binary,
            "TypeSerializer": TypeSerializer, "TypeDeserializer": TypeDeserializer,
            "TransferConfig": s3_transfer.TransferConfig,
            **{cls.__name__: cls for cls in errors.ALL}}
