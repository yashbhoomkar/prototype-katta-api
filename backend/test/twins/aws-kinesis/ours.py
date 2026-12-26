# Our side of the same names.
import time
from katta.aws import boto3, ClientError
k = boto3.client("kinesis")
S = "clicks"
NOSTREAM = "none"
