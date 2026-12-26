# The real side: google-cloud-firestore against the Firestore emulator on 127.0.0.1; no credential is used.
import os
import time
os.environ["FIRESTORE_EMULATOR_HOST"] = "127.0.0.1:18080"
from google.api_core import exceptions
from google.cloud import firestore
from google.cloud.firestore_v1 import FieldFilter, Or, And

PRODUCT = "Google Firestore emulator (google-cloud-cli:emulators) with google-cloud-firestore 2.34"


def setup(n, case):
    space = dict(globals())
    # Why a project per case: the emulator keeps each project's data apart
    space["db"] = firestore.Client(project=f"twin-{n}")
    return space
