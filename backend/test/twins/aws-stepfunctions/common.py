# Names both sides use in the cases.

def E(name, machine=None):
    return (machine or M).replace(":stateMachine:", ":execution:") + ":" + name


def start(name=None, data=None):
    kw = {"stateMachineArn": M}
    if name is not None:
        kw["name"] = name
    if data is not None:
        kw["input"] = data
    r = sf.start_execution(**kw)
    return ["executionArn" in r, "startDate" in r]


def done(name):
    time.sleep(1.5)
    r = sf.describe_execution(executionArn=E(name))
    return [r["status"], json.loads(r["output"]) if "output" in r else None, r.get("error"), r.get("cause"),
            json.loads(r["input"]), "stopDate" in r]


def history(name, **kw):
    return [e["type"] for e in sf.get_execution_history(executionArn=E(name), **kw)["events"]]
