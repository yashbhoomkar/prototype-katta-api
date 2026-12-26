# Our side of the same names.
import time
from katta.azure import (QueueClient, ResourceNotFoundError, ResourceExistsError, HttpResponseError, AzureError,
    TextBase64EncodePolicy, TextBase64DecodePolicy)
q = QueueClient("https://katta.queue.core.windows.net", "jobs")
nowhere = QueueClient("https://katta.queue.core.windows.net", "none")
