# The real side: the routes under FastAPI and uvicorn, two servers ("api" and "other"), and real httpx as the client.
import pathlib
import socket
import sys
import threading
import time

import fastapi
import httpx
import uvicorn

PRODUCT = f"FastAPI {fastapi.__version__}, uvicorn {uvicorn.__version__}, httpx {httpx.__version__}"
SOURCE = (pathlib.Path(__file__ if "__file__" in globals() else ".").resolve())


def serve(source):
    """One server process-like copy of the routes, with memory of its own, on a free port."""
    space = {"__name__": "routes"}
    text = source.replace("from katta import APIRouter, BaseModel, HTTPException, Request, Response, JSONResponse",
                          "from fastapi import APIRouter, HTTPException, Request, Response\n"
                          "from fastapi.responses import JSONResponse\nfrom pydantic import BaseModel")
    exec(text, space)
    app = fastapi.FastAPI()
    app.include_router(space["router"])
    sock = socket.socket()
    sock.bind(("127.0.0.1", 0))
    server = uvicorn.Server(uvicorn.Config(app, log_level="critical"))
    threading.Thread(target=server.run, kwargs={"sockets": [sock]}, daemon=True).start()
    while not server.started:
        time.sleep(0.01)
    return f"http://127.0.0.1:{sock.getsockname()[1]}"


def setup(n, case, source):
    urls = {"api": serve(source), "other": serve(source)}

    def http(name, **kw):
        return httpx.Client(base_url=urls.get(name, "http://nowhere.invalid"), trust_env=False, **kw)

    return {"http": http, "c": http("api"), "OTHER": urls["other"]}
