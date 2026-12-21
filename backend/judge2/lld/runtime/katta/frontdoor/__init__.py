"""The front door (23-LLD-JUDGE-PLAN.md section 5, 21-JUDGE-REWRITE.md section 5, 24-FORMATS.md section 14).

Why a package of its own: everything between "a caller sends a request" and "the reader's handler runs" lives here,
and none of it knows a problem. A problem arrives only as data (its endpoints from problem.yaml and the canvas's
caller arrows), so the URL shortener and every later problem go through the same code (23 section 8).

  api.py       the FastAPI subset the reader imports from katta: APIRouter, BaseModel, Field
  validate.py  FastAPI's typed parameters and its 422 `{"detail": [...]}` errors, shared by main.py and the handlers
  handlers.py  loading a part's `<name>.py` into one module instance per copy and registering its handlers
  mainpy.py    the read-only main.py, built from the endpoints and the caller arrows
  door.py      running one request through main.py into the design
"""
