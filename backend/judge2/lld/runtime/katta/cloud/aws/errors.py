"""The exception classes of `botocore.exceptions` that katta.errors has no need of, for `katta.aws`.

Why the rest come from katta.errors: the generic clients and boto3's clients here must raise the very same classes, so
one `except ClientError` catches both.
"""

from ...errors import (BotoCoreError, ClientError, EndpointConnectionError, ParamValidationError, ReadTimeoutError)


# Why: a setup error copied code often catches; never raised here, any credentials (or none) are accepted
class NoCredentialsError(BotoCoreError):
    def __init__(self):
        super().__init__("Unable to locate credentials")


# Why: caught by the same setup code; a region always has a default here
class NoRegionError(BotoCoreError):
    def __init__(self):
        super().__init__("You must specify a region.")


# Why: botocore's parent of the two connection failures
class ConnectTimeoutError(BotoCoreError):
    def __init__(self, endpoint_url):
        super().__init__(f'Connect timeout on endpoint URL: "{endpoint_url}"')


# Why: what a waiter raises when it gives up or meets a failure state
class WaiterError(BotoCoreError):
    def __init__(self, name, reason, last_response):
        super().__init__(f"Waiter {name} failed: {reason}")
        self.kwargs = {"name": name, "reason": reason}
        self.last_response = last_response


# Why: boto3.client("typo") or a service this simulation does not have
class UnknownServiceError(BotoCoreError):
    pass


# Why: get_paginator on an operation that does not page
class OperationNotPageableError(BotoCoreError):
    def __init__(self, operation_name):
        super().__init__(f"Operation cannot be paginated: {operation_name}")


# Why: generate_presigned_url with a method the client does not have
class UnknownClientMethodError(BotoCoreError):
    def __init__(self, method_name):
        super().__init__(f"Client does not have method: {method_name}")


# Why: a paginator given a page size it cannot use, or the same token twice
class PaginationError(BotoCoreError):
    def __init__(self, message):
        super().__init__(f"Error during pagination: {message}")


# Why: every name `botocore.exceptions` offers here
ALL = (BotoCoreError, ClientError, ParamValidationError, ReadTimeoutError, EndpointConnectionError, NoCredentialsError,
       NoRegionError, ConnectTimeoutError, WaiterError, UnknownServiceError, OperationNotPageableError,
       UnknownClientMethodError, PaginationError)
