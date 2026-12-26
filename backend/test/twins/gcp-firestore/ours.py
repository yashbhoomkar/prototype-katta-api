# Our side of the same names.
import time
from katta.gcp import firestore, exceptions
FieldFilter, Or, And = firestore.FieldFilter, firestore.Or, firestore.And
db = firestore.Client()
