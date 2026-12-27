# Our side of the same names.
import datetime
from datetime import timedelta
import time
from katta.gcp import spanner, exceptions
from katta.gcp.spanner_v1 import param_types
database = spanner.Client().instance("i").database("app-db")
