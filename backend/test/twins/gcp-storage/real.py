# The real side: google-cloud-storage against fake-gcs-server on 127.0.0.1 (the usual local stand-in; Google ships no
# emulator of Cloud Storage), with anonymous credentials.
import os
import time
os.environ["STORAGE_EMULATOR_HOST"] = "http://127.0.0.1:14443"
from google.api_core import exceptions
from google.auth.credentials import AnonymousCredentials
from google.cloud import storage

PRODUCT = "fake-gcs-server (fsouza/fake-gcs-server) with google-cloud-storage 3.18"


def setup(n, case):
    client = storage.Client(project="twin", credentials=AnonymousCredentials())
    client.create_bucket(f"images{n}")
    space = dict(globals())
    space.update(client=client, bucket=client.bucket(f"images{n}"), nowhere=client.bucket(f"none{n}"))
    return space
