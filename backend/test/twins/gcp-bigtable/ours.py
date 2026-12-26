# Our side of the same names.
import datetime
import time
from katta.gcp import bigtable, row_filters, exceptions
RowSet = bigtable.row_set.RowSet
table = bigtable.Client(project="twin").instance("i").table("events")
nowhere = bigtable.Client(project="twin").instance("i").table("none")
