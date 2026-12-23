# click_counter.py -- the worker (Azure Container Apps) that records the clicks. Copies are set on the canvas.
# Calibration design (correct): one entity per click in Azure Table Storage, so no row is changed twice however viral a
# link is. The message's id is the RowKey, so a delivery that repeats is refused and no click counts twice.
from katta.azure import DefaultAzureCredential, ResourceExistsError, TableClient

clicks = TableClient(endpoint="https://ubereatsclicks.table.core.windows.net", table_name="clicks",
                     credential=DefaultAzureCredential())


def on_message(message):
    """Why: records one click. Returning completes the message; a raise leaves it to be delivered again."""
    try:
        clicks.create_entity({"PartitionKey": str(message), "RowKey": message.message_id})
    except ResourceExistsError:
        pass  # Why: the same message again; it is already counted
