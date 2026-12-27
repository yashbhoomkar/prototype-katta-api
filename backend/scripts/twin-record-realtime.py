#!/usr/bin/env python3
"""Records what Centrifugo answers to test/twins/realtime (42-COMPONENT-ALGORITHMS.md C, "same kind" of realtime gateway).

Usage: python scripts/twin-record-realtime.py
Needs `websockets` and `requests` (installed outside the repo) and a local Centrifugo:
  docker run -p 127.0.0.1:19020:8000 -e CENTRIFUGO_CLIENT_INSECURE=true -e CENTRIFUGO_HTTP_API_KEY=k \
    -e CENTRIFUGO_CHANNEL_WITHOUT_NAMESPACE_ALLOW_SUBSCRIBE_FOR_CLIENT=true \
    -e CENTRIFUGO_CHANNEL_WITHOUT_NAMESPACE_PRESENCE=true centrifugo/centrifugo:v6
"""

import json
import pathlib

import requests
from websockets.sync.client import connect

FOLDER = pathlib.Path(__file__).resolve().parent.parent / "test" / "twins" / "realtime"
HOST, KEY = "127.0.0.1:19020", {"X-API-Key": "k"}


def api(method, body):
    reply = requests.post(f"http://{HOST}/api/{method}", json=body, headers=KEY, timeout=10).json()
    if "error" in reply:
        raise RuntimeError(reply["error"])
    return reply.get("result", {})


class Client:
    """One app's connection. Why a channel of its own: Centrifugo addresses channels, and "send to this connection" or
    "to this user" is how an application names them."""

    def __init__(self, run, name, user):
        self.ws, self.number, self.run, self.got = connect(f"ws://{HOST}/connection/websocket"), 0, run, []
        self.ask("connect", {})
        for channel in (f"conn_{name}", "all", *([f"user_{user}"] if user else ())):
            self.join(channel)

    def read(self, timeout):
        for line in self.ws.recv(timeout=timeout).split("\n"):
            frame = json.loads(line)
            if not frame:
                self.ws.send("{}")
                continue
            if "push" in frame and "pub" in frame["push"]:
                self.got.append(frame["push"]["pub"]["data"])
            yield frame

    # Why waited for: what follows must happen after the server has taken the command
    def ask(self, kind, body):
        self.number += 1
        self.ws.send(json.dumps({"id": self.number, kind: body}))
        while True:
            for frame in self.read(10):
                if frame.get("id") == self.number:
                    assert "error" not in frame, frame
                    return

    def join(self, channel):
        self.ask("subscribe", {"channel": self.run + channel})

    def leave(self, channel):
        self.ask("unsubscribe", {"channel": self.run + channel})

    # Why a short wait after the last message: nothing says when no more are coming
    def received(self):
        try:
            while True:
                list(self.read(0.5))
        except TimeoutError:
            got, self.got = self.got, []
            return got


def play(run, steps):
    clients, out = {}, []

    def publish(channel, message):
        api("publish", {"channel": run + channel, "data": message})

    def gone(name):
        client = clients.pop(name, None)
        if client:
            client.ws.close()

    for op, *args in steps:
        if op == "connect":
            gone(args[0])
            clients[args[0]] = Client(run, args[0], args[1] if len(args) > 1 else None)
            out.append(True)
        elif op == "disconnect":
            gone(args[0])
            out.append(None)
        elif op == "close":
            gone(args[0])
            out.append(None)
        elif op == "received":
            out.append(clients[args[0]].received() if args[0] in clients else [])
        elif op == "exists":
            out.append(api("presence", {"channel": f"{run}conn_{args[0]}"}).get("presence", {}) != {})
        elif op in ("join", "leave"):
            getattr(clients[args[1]], op)(args[0])
            out.append(None)
        else:
            channel = {"send": "conn_", "publish": "", "user": "user_", "all": "all"}[op]
            publish(channel + (args[0] if len(args) > 1 else ""), args[-1])
            out.append(None)
    for name in list(clients):
        gone(name)
    return out


def main():
    info = api("info", {})["nodes"][0]
    cases = {c["name"]: play(f"c{n}_", c["steps"]) for n, c in enumerate(json.loads((FOLDER / "cases.json").read_text()))}
    lines = ",\n".join(f"  {json.dumps(k)}: {json.dumps(v)}" for k, v in cases.items())
    (FOLDER / "cases.recorded.json").write_text(
        f'{{"recorded_with": {json.dumps("Centrifugo " + info["version"])}, "cases": {{\n{lines}\n}}}}\n')
    print(len(cases))


if __name__ == "__main__":
    main()
