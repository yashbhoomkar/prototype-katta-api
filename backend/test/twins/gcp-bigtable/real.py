# The real side: google-cloud-bigtable against the Bigtable emulator on 127.0.0.1; no credential is used.
import datetime
import os
import time
os.environ["BIGTABLE_EMULATOR_HOST"] = "127.0.0.1:18086"
from google.api_core import exceptions
from google.cloud import bigtable
from google.cloud.bigtable import column_family, row_filters
from google.cloud.bigtable.row_set import RowSet

PRODUCT = "Google Bigtable emulator (google-cloud-cli:emulators) with google-cloud-bigtable 2.52"


def setup(n, case):
    client = bigtable.Client(project="twin", admin=True)
    table = client.instance("i").table(f"events{n}")
    table.create(column_families={"stats": column_family.MaxVersionsGCRule(1),
                                  "log": column_family.MaxAgeGCRule(datetime.timedelta(days=7))})
    space = dict(globals())
    space.update(table=table, nowhere=client.instance("i").table(f"none{n}"))
    return space
