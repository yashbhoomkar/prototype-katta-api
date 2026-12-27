# Our side of the same names.
import time
from katta.azure import (ServiceBusClient, ServiceBusMessage, ServiceBusReceiveMode, ServiceBusSubQueue,
    ServiceBusError, MessageLockLostError, SessionLockLostError, MessageAlreadySettled, MessagingEntityNotFoundError,
    SessionCannotBeLockedError, MessageSizeExceededError, NEXT_AVAILABLE_SESSION, AutoLockRenewer,
    ServiceBusSessionFilter, OperationTimeoutError)
client = ServiceBusClient("katta.servicebus.windows.net", None)
NAME = "jobs"
NOWHERE = "none"
