"""Every sandbox limit in one place, so a fairness change is a one-line review and the browser and the
server runner can never disagree about a number.

Why a limit exists at all: the same reader code runs in the browser and on the server, and a loop that never
ends or a list that eats memory must end in a clear verdict ("Time Limit Exceeded"), not a frozen tab or a
dead runner. These limits are *fair limits* (a correct design stays far below them) and defence in depth: on
the server the runner itself (no network, no secrets, wall-clock kill) is the real boundary.
"""

# Why a plain class of constants and not a config file: the values are part of the judge's contract (a test's
# "Time Limit" verdict means the same thing for every reader), so changing them is a code change with review.


class Limits:
    # Why 200_000: a handler that does a few hundred statements per request is normal; 200k leaves 1000x
    # headroom for loops over seeded data while still ending a runaway loop in about 0.1 s of Pyodide time
    # (measured: ~3M traced statements per second).
    MAX_STATEMENTS_PER_REQUEST = 200_000

    # Why 5_000 calls to parts: a call runs the simulator's code, which no statement budget counts, and one line can
    # make hundreds of thousands of them (`[table.get_item(...) for i in ...]`): ten minutes of judging. At about a
    # millisecond a call this stops such a request within seconds; an honest handler makes a few dozen.
    MAX_CALLS_PER_REQUEST = 5_000

    # Why a separate, larger budget for loading modules: importing a module runs its top level once per world
    # (class bodies, constant tables), which is legitimately heavier than one request.
    MAX_STATEMENTS_PER_LOAD = 1_000_000

    # Why 64 MiB: a request's own allocations (tracemalloc peak since the request began) should be a few
    # kilobytes; 64 MiB leaves room for building a large JSON body and still stops `[0] * 10**9` early.
    MAX_MEMORY_BYTES = 64 * 1024 * 1024

    # Why 300: deep enough for recursive tree walks over seeded data, shallow enough that a runaway recursion
    # stops long before the WebAssembly stack does. The harness itself uses about 20 frames of it.
    MAX_RECURSION_DEPTH = 300

    # Why 1 MiB: the biggest honest response in the 12 problems is a page of a few hundred rows; anything
    # above 1 MiB is a bug (or an attack on the response path) and would also slow every trace down.
    MAX_RESPONSE_BYTES = 1024 * 1024

    # Why check memory only every N statements: tracemalloc's counters are cheap but not free, and a request
    # that allocates in one statement is caught by the check after that statement anyway.
    MEMORY_CHECK_EVERY = 64

    # Why a cap on recorded lines: the trace lists distinct (file, line) pairs, which is bounded by the size of
    # the reader's files; the cap only guards against a pathological 'exec'-free but huge file set.
    MAX_TRACE_LINES = 20_000

    # Why a cap on captured print output: print is useful when debugging, but unbounded output is a memory
    # and trace-size attack.
    MAX_LOG_LINES = 200
    MAX_LOG_LINE_CHARS = 500

    # Why a cap on one sleep: `time.sleep` advances only the simulated clock (it costs no real time), but an
    # absurd sleep would push every later TTL and timeout in the world past its deadline.
    MAX_SLEEP_MS = 60_000

    # Why a cap on source size: parsing and tracing cost scale with it, and the AST check runs on all of it.
    MAX_SOURCE_BYTES = 256 * 1024

    # Why a cap on violations listed: the reader needs the first few; a file full of them would otherwise
    # produce a wall of text.
    MAX_VIOLATIONS_REPORTED = 20


def limits_from(numbers):
    """`Limits` with one problem's L-G13 numbers ({statements_per_request, memory_mb, response_bytes}) over it.

    Why a subclass: every guard reads the limits as attributes, so only the changed ones differ; None means the defaults.
    """
    if not numbers:
        return Limits
    return type("ProblemLimits", (Limits,), {
        "MAX_STATEMENTS_PER_REQUEST": numbers["statements_per_request"],
        "MAX_MEMORY_BYTES": numbers["memory_mb"] * 1024 * 1024,
        "MAX_RESPONSE_BYTES": numbers["response_bytes"],
    })
