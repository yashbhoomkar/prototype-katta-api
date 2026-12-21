"""The exceptions of httpx, the outbound HTTP client's library (24-FORMATS.md section 14.4, Decision C2).

Why a module of their own (not errors.py): httpx's names clash with names already at the katta door (ReadTimeout and
WriteTimeout are cassandra-driver's, RequestError and TransportError are opensearch-py's, WriteError is pymongo's), so
the reader reaches these through the `httpx` namespace (`from katta import httpx`, 24 section 20.3), exactly as code
at work writes `except httpx.ReadTimeout`. The hierarchy is httpx's own (docs/exceptions.md [S279]).

Why dependency-free: the client and the sandbox both import it; nothing here may pull either in.
"""

import types as _types


class HTTPError(Exception):
    """httpx.HTTPError: the base of RequestError and HTTPStatusError.

    Why `request` raises when unset: httpx's property raises RuntimeError("The .request property has not been set.")
    so code that reads it on an error built by hand learns the same thing it would at work.
    """

    # Why the message only: httpx's own constructor takes just the message; request and response are keywords below.
    def __init__(self, message):
        super().__init__(message)
        self._request = None

    # Why: httpx's property: raises until set, as the real one does
    @property
    def request(self):
        if self._request is None:
            raise RuntimeError("The .request property has not been set.")
        return self._request

    # Why: the client attaches the request after building the error
    @request.setter
    def request(self, value):
        self._request = value


class RequestError(HTTPError):
    """httpx.RequestError: something went wrong while sending the request (no response exists)."""

    # Why `request=` as a keyword: httpx's signature is RequestError(message, *, request=None).
    def __init__(self, message, *, request=None):
        super().__init__(message)
        self._request = request


# Why each class below exists: httpx raises exactly these, and a reader's `except httpx.TimeoutException` must catch
# all four timeouts while `except httpx.ReadTimeout` catches only the one the simulator raises for a slow answer.
class TransportError(RequestError):
    pass


# Why: httpx's base of the four timeouts; `except httpx.TimeoutException` catches them all
class TimeoutException(TransportError):
    pass


# Why: no connection within the timeout (24 14.4's table)
class ConnectTimeout(TimeoutException):
    pass


# Why: a part slower than the client's timeout; its work still happened (Decision C6)
class ReadTimeout(TimeoutException):
    pass


# Why: kept for copied `except` clauses; sending never waits here
class WriteTimeout(TimeoutException):
    pass


# Why: kept for copied `except` clauses; there is no connection pool here
class PoolTimeout(TimeoutException):
    pass


# Why: the network-level failures; ConnectError is what a refused connection or an unknown host raises.
class NetworkError(TransportError):
    pass


# Why: a refused connection or a host nobody answers for
class ConnectError(NetworkError):
    pass


# Why: kept for copied `except` clauses (a read that fails mid-body)
class ReadError(NetworkError):
    pass


# Why: kept for copied `except` clauses (a send that fails mid-body)
class WriteError(NetworkError):
    pass


# Why: kept for copied `except` clauses (closing a connection fails)
class CloseError(NetworkError):
    pass


# Why RemoteProtocolError: httpx raises it when the server closes the connection without an answer, which is what a
# server copy that dies mid-request does (24 section 15.4 rule 2).
class ProtocolError(TransportError):
    pass


# Why: httpx's subclass for a malformed request on our side; kept for completeness
class LocalProtocolError(ProtocolError):
    pass


# Why: the server closed without answering (a copy died mid-request)
class RemoteProtocolError(ProtocolError):
    pass


# Why kept though never raised here: copied code names them in `except` tuples, and a missing name is a NameError.
class ProxyError(TransportError):
    pass


# Why: httpx raises it for a URL scheme it cannot send; kept for copied code
class UnsupportedProtocol(TransportError):
    pass


# Why: httpx raises it for an undecodable body; kept for copied code
class DecodingError(RequestError):
    pass


# Why: raised after MAX_REDIRECTS when following redirects
class TooManyRedirects(RequestError):
    pass


class HTTPStatusError(HTTPError):
    """httpx.HTTPStatusError: raised by `raise_for_status()` for any status that is not 2xx (24 section 14.4)."""

    # Why both keywords are required: httpx's signature is HTTPStatusError(message, *, request, response).
    def __init__(self, message, *, request, response):
        super().__init__(message)
        self._request = request
        self.response = response


class InvalidURL(Exception):
    """httpx.InvalidURL: a URL that cannot be parsed or has no host."""


# Why one tuple: the namespace below and the tests read the same list, so a class added here is exported.
_CLASSES = (HTTPError, RequestError, TransportError, TimeoutException, ConnectTimeout, ReadTimeout, WriteTimeout,
            PoolTimeout, NetworkError, ConnectError, ReadError, WriteError, CloseError, ProtocolError,
            LocalProtocolError, RemoteProtocolError, ProxyError, UnsupportedProtocol, DecodingError, TooManyRedirects,
            HTTPStatusError, InvalidURL)

# Why printed as httpx's: a traceback or `type(e).__module__` must read like the real library.
for _cls in _CLASSES:
    _cls.__module__ = "httpx"


def make_httpx_namespace(extra=None):
    """A fresh `httpx` module object holding the exception classes (plus `extra`, e.g. Timeout).

    Why fresh per world: a module object is mutable; a reader who rebinds `httpx.ReadTimeout` must not change what the
    next world's reader sees (the same reason the sandbox builds its facades per world).
    """
    mod = _types.ModuleType("httpx")
    for cls in _CLASSES:
        mod.__dict__[cls.__name__] = cls
    for name, value in (extra or {}).items():
        mod.__dict__[name] = value
    return mod
