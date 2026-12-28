# The same routes for both servers: our server part and FastAPI under uvicorn (real.py swaps only the import line).
from katta import APIRouter, BaseModel, HTTPException, Request, Response, JSONResponse

router = APIRouter()


class Order(BaseModel):
    cents: int


@router.get("/items/{item_id}")
def item(item_id: int, q: str = "none"):
    return {"id": item_id, "q": q}


@router.post("/orders", status_code=201)
def order(body: Order):
    return {"cents": body.cents}


@router.get("/status/{code}")
def status(code: int):
    raise HTTPException(code, detail={"code": code})


@router.get("/boom")
def boom():
    raise ValueError("secret")


@router.get("/echo")
@router.post("/echo")
@router.put("/echo")
def echo(request: Request):
    return {"method": request.method, "auth": request.headers.get("authorization"),
            "type": request.headers.get("content-type"), "cookie": request.headers.get("cookie")}


@router.get("/go/{code}")
@router.post("/go/{code}")
@router.put("/go/{code}")
def go(code: int, to: str = "/echo"):
    return Response(None, code, {"Location": to})


@router.get("/loop")
def loop():
    return Response(None, 302, {"Location": "/loop"})


@router.get("/login")
def login():
    return JSONResponse({"ok": True}, 200, {"Set-Cookie": "session=abc; Path=/"})


@router.get("/limited")
def limited():
    raise HTTPException(429, headers={"Retry-After": "7"})


@router.get("/unavailable")
def unavailable():
    raise HTTPException(503)
