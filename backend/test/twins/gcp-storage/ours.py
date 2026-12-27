# Our side of the same names.
import time
from katta.gcp import storage, exceptions
client = storage.Client()
bucket = client.bucket("images")
nowhere = client.bucket("none")
