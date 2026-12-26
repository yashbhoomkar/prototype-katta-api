"""Parts whose code is not Python: a compiled program per copy, talking to the world through one door.

Why a package of its own: it is put into the runtime only when a design needs it (env/pyodideNode.js), so a reader who
writes Python downloads and imports none of it.
"""
