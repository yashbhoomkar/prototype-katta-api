# Names both sides use in the cases.

# Why cut down: the stack trace and request id differ by design; type and message are what code reads
def call(event):
    got = invoke(event)
    if isinstance(got, dict) and "errorMessage" in got:
        return [got.get("errorType"), got["errorMessage"]]
    if isinstance(got, float) and got != got:
        return "NaN"
    return got
