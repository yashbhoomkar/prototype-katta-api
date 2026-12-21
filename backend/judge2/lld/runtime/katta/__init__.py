"""katta: the runtime of the LLD judge.

Why one package: the same files run in Pyodide in the browser and in the server runner (Pyodide inside Node),
so a trace, a random draw or a query plan is identical in both by construction.
"""

# Why a version string: the trace carries it, so a stored trace says which runtime made it.
RUNTIME_VERSION = "L3"
