# The real side: google-cloud-spanner against the Spanner emulator on 127.0.0.1; no credential is used.
import datetime
from datetime import timedelta
import os
import time
os.environ["SPANNER_EMULATOR_HOST"] = "127.0.0.1:19010"
from google.api_core import exceptions
from google.cloud import spanner
from google.cloud.spanner_v1 import param_types

PRODUCT = "Google Cloud Spanner emulator (cloud-spanner-emulator) with google-cloud-spanner 3.72"
# Why the same tables as ours.js, in Spanner's own words
DDL = ["CREATE TABLE links (code STRING(MAX) NOT NULL, url STRING(MAX) NOT NULL, hits INT64) PRIMARY KEY (code)",
       "CREATE TABLE visits (link STRING(MAX) NOT NULL, ts INT64 NOT NULL, note STRING(MAX), seen BOOL) "
       "PRIMARY KEY (link, ts)"]


def setup(n, case):
    client = spanner.Client(project="twin")
    instance = client.instance("ii", configuration_name="projects/twin/instanceConfigs/emulator-config")
    if not instance.exists():
        instance.create().result(30)
    database = instance.database(f"d{n}"[:30], ddl_statements=DDL)
    database.create().result(60)
    space = dict(globals())
    space["database"] = database
    return space
