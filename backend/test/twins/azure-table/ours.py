# Our side of the same names.
from katta.azure import (TableServiceClient, TableTransactionError, UpdateMode, MatchConditions, EntityProperty,
    EdmType, ResourceNotFoundError, ResourceExistsError, ResourceModifiedError, HttpResponseError)
svc = TableServiceClient("https://katta.table.core.windows.net")
t = svc.get_table_client("people")
nowhere = svc.get_table_client("none")
