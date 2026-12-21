"""Error types of the sandbox. One file so the runtime, the tests and the verdict code share the same names."""


class SandboxViolation(Exception):
    """The reader's code broke a rule before it ran (static check) or tried a refused action while running.

    Why an Exception subclass (not BaseException): a reader may legitimately catch it with `except Exception`
    around a refused call; the refusal still stands, the call never happened.
    """

    def __init__(self, message, file=None, line=None, column=None, rule=None):
        super().__init__(message)
        self.message = message
        self.file = file
        self.line = line
        self.column = column
        self.rule = rule

    def to_dict(self):
        # Why a plain dict: the JS side and the result screen read this over JSON.
        return {"kind": "SandboxViolation", "rule": self.rule, "file": self.file,
                "line": self.line, "column": self.column, "message": self.message}


class SandboxLimitError(BaseException):
    """Base of the three limit errors.

    Why BaseException: a reader's `except Exception:` must not be able to swallow a limit and keep looping.
    (The static check also refuses bare `except:` and `except BaseException`, so the limit always reaches the
    harness.)
    """

    kind = "LimitExceeded"

    def __init__(self, message):
        super().__init__(message)
        self.message = message

    def to_dict(self):
        return {"kind": self.kind, "message": self.message}


class TimeLimitExceeded(SandboxLimitError):
    kind = "TimeLimitExceeded"


class MemoryLimitExceeded(SandboxLimitError):
    kind = "MemoryLimitExceeded"


class ResponseTooLarge(SandboxLimitError):
    kind = "ResponseTooLarge"


class RaceSignal(BaseException):
    """Base of the race runner's own control signals (race.py): "pause this request here" and "this replay differs".

    Why BaseException, and why here: the signal is raised inside a reader's call to a part and must travel up through
    the reader's frames untouched. `except Exception` cannot catch a BaseException, and the static check already
    refuses bare `except:`, the name `BaseException` and defining `__exit__`, so no reader construct can swallow it;
    the sandbox (core.py) knows only this base so it can hand it back to the race runner instead of turning it into a
    trace error.
    """
