# The judge: Python logic in every component, Run and Submit

**2026-12-23 (L15): the old judge is removed.** This file is kept as the record of the removed design: only its stored submissions (read only, section 9.2), the saved files and the judge-runner (section 6.1) remain. The judges are `backend/judge2/` (`context/21-JUDGE-REWRITE.md`).

Status: **draft for the owner's review (2026-12-16)**. Nothing here is built yet. It extends `API-DESIGN.md`
(§3.3 workspace, §3.3.1 canvas, §3.3.3 simulator) and replaces the "Submissions and a judge" line in its §6.

Owner's direction (2026-12-16):
- "LeetCode for system design": a problem set, and a judge that says whether a design is right.
- The reader drags components onto the canvas and wires them; **tapping a component opens a file** where they write
  its logic. This is where the low-level design (LLD) happens.
- **Python** is the language (owner: "people are more comfortable with python"). C++ and Java may follow.
- A **stress test** is part of the judge.

## 1. The idea in one picture

```
 problem (us)                     reader                               judge
 ─────────────                    ──────                               ─────
 contract: the functions   ──►  canvas: parts + arrows          ──►  1. Compile     does it parse, match the contract?
 the apps must be able to        files: Python per part              2. Wiring      does the code only use the arrows drawn?
 call, the data shapes,          (services, schemas, caches,         3. Correctness the LeetCode-style tests, run for real
 the traffic                     topics, schedulers)                 4. Trace       what each function actually did
                                                                     5. Scale       load, stress, failure on the simulator
 tests: correctness                                                  6. Review      hints that don't change the verdict
 scenarios + scale targets                                           ──► verdict + stress score + hints
```

The judge never compares a design with a model answer. Any design that behaves correctly and holds the load passes,
the way any correct program passes on LeetCode.

## 2. What the reader sees

- The canvas as today, plus a **file per part**. Tapping a part opens its file in an editor beside the canvas
  (tabs, like an IDE). A part's panel opens on its **Description** tab (§9.1); the file is made from a template only when the reader first
  opens the **Code** tab, and a **service** file still exactly equal to its template counts as not coded (a cache, topic or schedule template
  is a complete one-line setting that a reader may keep as it is).
- **Compute parts can share one file.** Two servers drawn behind a load balancer that run the same service point at
  the same file (the settings panel has "File: order_service.py"); they are copies of one service. Every other part
  (store, cache, topic, schedule) has a file of its own: two of them naming the same file is a Compile Error, because a
  store's replicas and shards are its settings, not extra parts.
- **Contract panel:** the functions the problem requires, each with its caller, traffic share and latency target.
  A function no service defines yet is shown in red.
- **Run** (browser, visible tests, free, instant) and **Submit** (server, all tests, saved). Results panel per stage;
  clicking a failure jumps to the file and line, or highlights the part.

## 3. The files

All files are Python. Each kind of part has its own kind of file; the template says what goes in it.

**One naming rule:** a file's name is its file name without `.py` (`orders_db.py` is `"orders_db"`), and that name is
what every SDK call uses (`db("orders_db")`, `publish("order_events")`, `call("order_service", ...)`). A file's kind
comes from the part it is attached to, never from its name, so names are free (`[a-z][a-z0-9_]*`).

| Part (role, §3.3.3) | File | Holds |
|---|---|---|
| `compute` (server, function, worker, workflow, realtime-gateway) | **service** `*.py` | Functions: contract functions it serves, internal functions others call, message handlers |
| `store` (every database, object storage) | **schema** (e.g. `orders_db.py`) | Tables: fields, key, indexes |
| `cache` | **cache** (e.g. `menu_cache.py`) | One `Cache(...)` line: TTL, eviction, size |
| `queue`, `fanout` (queue, event-stream, pubsub) | **topic** (e.g. `order_events.py`) | The message type and delivery mode |
| `source` scheduler | **schedule** (e.g. `expire_unpaid.py`) | Which function runs, how often |
| `sink` external services | **read-only** | The problem's mock of the outside service (payments, push, maps): its functions and behaviour, documented |
| `source` client, `proxy`, `edge-cache` | none | Clients are driven by the tests; proxies route automatically (§3.6) |

### 3.1 Service file

```python
from katta import call, db, cache, publish, external, on, new_id, now, UserError
from contract import Order, OrderItem  # types the problem gives

def place_order(customer_id: str, restaurant_id: str, items: list[OrderItem], idempotency_key: str) -> Order:
    orders = db("orders_db")
    seen = orders.Orders.find_one(idempotency_key=idempotency_key)
    if seen:
        return seen
    total = sum(i.price * i.qty for i in items)
    payment = external("payments").charge(customer_id, total, idempotency_key)
    if not payment.ok:
        raise UserError("payment_failed")
    order = Order(id=new_id(), customer_id=customer_id, restaurant_id=restaurant_id,
                  items=items, total=total, status="paid", idempotency_key=idempotency_key)
    orders.Orders.insert(order)
    publish("order_events", {"type": "order_placed", "order_id": order.id})
    return order

@on("order_events")
def on_order_event(msg):
    if msg["type"] == "order_placed":
        external("push").send(...)
```

- **Arguments and results are typed records.** The harness turns each contract argument into the problem's type
  (`items` arrives as a list of `OrderItem`), and every record allows both `item.price` and `item["price"]`. Building
  one (`Order(...)`) checks the problem's required fields. Store rows come back as records too.
- **Contract functions** are found by name. Each must be defined in exactly one file, and that file must be on a part
  the caller's client can reach.
- **Or written as a small server.** When the judge file gives a function an `http` endpoint (§8.1), the function under
  the matching route decorator serves it, whatever its Python name, and its parameters may come in any order (each
  argument goes to the parameter of that name). A plain function with the contract's name and no decorator still counts,
  so saved code keeps working. Everything after this (calls, traces, profiles) still calls it by the contract's name.

  ```python
  from katta import app, db, HTTPException

  @app.get("/links/{code}")
  def open_link(code: str):
      link = db("links_db").Links.get(code)
      if link is None:
          raise HTTPException(404, "not_found")
      return {"code": link.code, "url": link.url}
  ```

  This is our own small version inside `katta`, not the real FastAPI: no network, no async, and only the five verbs.
- **Internal functions** are any other top-level functions; other services call them with `call("order_service", "fn", ...)`.
- **Handlers** are marked `@on("<topic file>")`.
- Module-level variables are allowed but **not shared**: every service runs as at least two copies (§5.3), so state kept
  in a Python global is lost or split, as it would be on real servers. State belongs in a store or cache.

### 3.2 Schema file

```python
from katta import Table, key, index, unique

class Orders(Table):
    id: str = key()
    customer_id: str = index()
    idempotency_key: str = unique()
    restaurant_id: str
    items: list
    total: float
    status: str
```

- A table is the reader's own class; `insert` takes a record or a dict with its fields (a contract `Order` fits
  `Orders` when the fields match) and checks the declared fields are present.
- A store file may declare several tables. `key()` is required, once per table; `index()` and `unique()` are optional.
- Which operations a store allows depends on its block:

  | Store kind | Operations |
  |---|---|
  | SQL, document, graph databases | `insert(row)`, `get(key)`, `update(key, **fields)`, `delete(key)`, `find(**equals)`, `find_one(**equals)`, `update_if(key, expect={...}, **fields)`, `transaction()` (all-or-nothing) |
  | Wide-column, search, time-series, other databases | `insert`, `get`, `update`, `delete`, `find`, `find_one` (no transactions) |
  | Key-value store, object storage | `put(row)` (insert or replace by key), `get(key)`, `delete(key)` only |

  Any other operation on a store is an `AttributeError` naming the store kind, the same in the browser and on the
  server (the in-memory store classes are shared code, §6).
- Values are compared by content: a dict field is the same value whatever order its keys were written in, for `unique`,
  `find` and cache keys alike. An operation given something that is not a dict where it needs one
  (`update_if("o1", None, ...)`) is a `SchemaError`.
- `find` on a field without an index works, but it is a **full scan**: correct in the tests, and charged as expensive
  in the scale stage (§7.3).

### 3.3 Cache, topic and schedule files

```python
# menu_cache.py
from katta import Cache
cache = Cache(ttl_seconds=300, eviction="lru", max_items=100_000)

# order_events.py
from katta import Topic
topic = Topic(delivery="at_least_once")      # queue: each message to one consumer; pubsub/stream: to every consumer
# a stream may add: ordered_by="order_id"

# expire_unpaid.py
from katta import Every
schedule = Every(minutes=5, call=("order_service", "expire_unpaid_orders"))
```

### 3.4 A part as a folder

A part may be one flat file (`link_server.py`) or one folder (`link_server/routes.py`). **One folder is one machine.**
The canvas part's `file` is its entry file; the part's name, in `call("link_server")`, `db("links_db")`, the wiring checks,
the results and the hints, is the folder (for a flat file, as always, the file name without `.py`). Messages name the real
path, `link_server/routes.py` line 7. A path is `name.py` or `folder/name.py` (both names `[a-z][a-z0-9_]*`): one level,
no `..`, no leading `/`. The limits are the same: 40 files, 20 KB a file, 200 KB in all.

- **Helpers.** Any other file in a used part's folder is a helper of that part. A file in a folder imports a helper with one
  dot: `from .codes import make_code` or `from . import codes`. One dot always means "this folder", so it never clashes
  with a module of Python's own (`json`, `random`). A flat file has no folder, so a relative import in it is still refused.
- **No other import.** Two dots, or the name of another part, is refused, and the message names the call that reaches a part of that kind (parts talk over the
  network, not by import): `link_server cannot import link_db: parts talk over the network, not by import. Use db("link_db") to reach it (it needs an arrow from link_server).`
  The calls are `db("x")` for a store, `cache("x")` for a cache, `call("x", "function", ...)` for a service and `publish("x", ...)` for a topic; a part of
  another kind, or two dots with no name, gets `link_server cannot import from link_db. Draw an arrow and call it.` The static check (`_kcheck.py`) and the import hook
  of the run (`_kviews.py`) use the same function, so the words are the same. The part kinds come from the canvas, as the run is told them.
  A missing helper says which file it looked for (`there is no file link_server/codes.py`). A circular import says the
  chain (`circular import: link_server/routes.py imports link_server/a.py imports link_server/b.py imports link_server/a.py`).
  `from . import *` and `import *` from a helper are refused: name what you import.
- **What may be written where.** Endpoints (`@app.get`, ...), `@on` handlers, `Table`, `Cache`, `Topic`, `Every` and the
  contract's functions are written in the entry file only; in a helper each is a Compile Error naming the entry file.
  A function imported from a helper is not a function of the part, so importing one never makes it an endpoint.
- **A helper runs as the part that imported it.** Its SDK calls (`db`, `cache`, `call`, `now`, `log`) have the part's
  arrows (checked before anything runs, at the helper's own line, and again at run time), the part's trace names, line
  budget and limits, and its log.
- **Each copy loads its own helpers.** Two copies of a server never share a helper's module state, and a restart or an
  unload drops the helpers with their part, so a wrong design that keeps state in a helper cannot pass by luck.
- **Compile Errors about the canvas:** a flat file and a folder with the same name both used by parts; two parts using
  different entry files in one folder; a store, cache, topic or schedule sharing a folder with another part (compute parts
  may share one, as they share a file). A helper in a folder no part uses is ignored, like an unused flat file.
- **Old work keeps working:** flat files give the same verdicts and messages as before.

## 4. The SDK (`katta`)

The only way the reader's code reaches other parts. The same names in the browser and on the server.

| Call | Does | Arrow needed (§5.2) |
|---|---|---|
| `call(service, fn, *args)` | Live call to a function in another service file | this part → a part running `service` |
| `db(store).<Table>.<op>(...)` | Store operation (§3.2) | this part → that store |
| `cache(name).get(k)` / `.set(k, v, ttl=None)` / `.delete(k)` | Cache operation | this part → that cache |
| `publish(topic, msg)` | Send a message, returns at once | this part → that topic |
| `@on(topic)` | Marks a handler | that topic → this part |
| `external(name).<fn>(...)` | Call the problem's mock outside service | this part → that sink |
| `new_id()`, `now()` | Seeded ids and a virtual clock, so every run is the same | none |
| `log(*args)` | Shown in the results of **visible** tests, at most 64 KB per run; dropped in hidden tests (§7.2) | none |
| `UserError(code)` | An expected failure the tests can check for (`{"error": "payment_failed"}`) | none |
| `app.get/post/put/patch/delete(path)` | A route decorator: the function under it serves the problem's endpoint with that method and path (§3.1) | none |
| `Unavailable`, `Timeout` | What a call to a store or a cache raises **when the judge makes that part fail** (`fail` fault, §5.3.1): `Unavailable` is an error answer, `Timeout` is no answer in time. Both are subclasses of `KattaError`, which `except KattaError` catches too. Importable from `katta` like `UserError`; raised by the harness, never built by reader code | none |
| `HTTPException(status_code, detail)` | A `UserError` that also has a status; `detail` is the error code, so a test still expects `{"error": "not_found"}`. It crosses `call(...)` like a `UserError` and is caught by `except UserError` | none |

- Values crossing a call, a store, a cache or a topic are **copied** (as JSON-like data), as they would be over a
  network. Changing an object after storing it does not change the stored row.
- Allowed imports: the `katta` and `contract` modules and a short list of the standard library (`math`, `json`, `re`,
  `datetime`, `dataclasses`, `typing`, `enum`, `collections`, `itertools`, `functools`, `heapq`, `bisect`, `decimal`,
  `uuid` with ids replaced by `new_id` (`uuid1`, `uuid4`, `uuid6`, `uuid7` and `uuid8` all come from the id generator), and `random`, seeded). The `datetime` a reader imports is a
  wrapper module: its `datetime` and `date` are subclasses of the real ones whose `now()`, `today()` and `utcnow()`
  read the virtual clock (the C types can't be patched in place); every `datetime` or `date` a reader can get is one of these
  subclasses (`min`, `max`, `.date()`, arithmetic, `replace`, `astimezone`, `fromisoformat` and the rest), and a naive value is UTC
  for `timestamp()` and `astimezone()`, so nothing depends on the time zone of the machine. `random` is seeded: `random.seed()` with no argument, and every `random.Random()` made without a seed, use the fixed
  seed (the harness replaces `Random.seed`, which `Random.__init__` calls), the functions a reader calls on the module
  (`random.choice` and the like) belong to a generator made for each service copy each time its modules load, seeded from the fixed seed, the
  part and the copy's index so two copies don't draw the same numbers (so it is
  fresh in every scenario and after a restart), `setstate` and `getstate` are left out, and
  `random.SystemRandom` raises (it reads the operating system's real randomness); `secrets` is not allowed. So nothing
  reads the real time or real randomness, and the CI determinism test (§8.4) covers each of these, `random.Random()` included. Everything else (`os`, `sys`, `socket`, `subprocess`, `importlib`, `js`,
  `pyodide`, `ctypes`, `open`) raises an import error naming the line. A file imports no other file of the reader's, with one
  exception: a file in a folder imports the other files of its own folder with one dot (§3.4).

## 5. The stages of a run

A run takes the canvas (format 1, §3.3.1) and the files (§9.1). The stages run in order, and the first stage that fails
gives the verdict. Run and Submit use the same code (§6).

### 5.1 Compile

- Every file parses (`ast`). Errors give file, line, column and Python's message.
- Every file kind has the shape its template needs (a schema declares tables, a cache file has one `Cache`, ...).
- **The contract:** each contract function is defined exactly once, with the same parameter names in the same order.
  Type hints are optional and not compared as text; types are checked at runtime (§5.3). A function with an `http`
  endpoint (§8.1) is served by the function under its route (names the same, in any order), or by a plain function of its
  name; one place decides which (`core/endpoints.js`), and the run calls what the static checks accepted. Compile Errors
  with file and line: the same endpoint served twice; a route the problem does not list (naming the close one when only
  the method or a path parameter differs; in a problem with no `http` any route is "not listed"); wrong parameters; a
  path that is not a literal string; a route decorator on anything but a top-level function; an `async def` under a
  route. An endpoint nobody serves says `POST /links is not served by any file`, with the signature.
- Every part that needs a file has one, and every file is used by some part (an unused file is a hint, not an error).
  A part with only a description (§9.1) has no file. Only parts that need a file count (compute,
  store, cache, topic, scheduler); a description on a client, proxy or external part is simply ignored. If **any** such
  part is described but not coded, or no part has code at all, Run and Submit do no code stage and judge the canvas
  alone with the HLD judge (§5.7). Coded parts are never judged on their own while others are missing.
- **Restricted Python**, so reader code can't reach the interpreter's internals (`sys`, frames, other modules' state),
  which would let it switch off the line count (§5.3), keep state where a restart doesn't clear it, or talk to the
  harness. Checked on the `ast`, each a Compile Error naming the file and line:
  - no name or attribute that starts with `__`, except reading `__name__` and `__doc__`, and calling one of
    `__init__`, `__post_init__`, `__eq__`, `__ne__`, `__lt__`, `__le__`, `__gt__`, `__ge__`, `__hash__`, `__repr__` and
    `__str__` directly on a **zero-argument** `super()` (`super().__init__(m)`). Two-argument `super(...)` is not
    allowed, and `__getattribute__`, `__getattr__`, `__reduce__` and the rest are never allowed, on `super()` or
    anywhere. A class may still *define* `__init__`, `__eq__` and the like,
    and `if __name__ == "__main__":` is fine. `self.__dict__`, `__class__` and the rest stay out (they lead to
    `__subclasses__()` and the importer); the templates show the usual alternatives (`type(x).__name__`,
    `dataclasses.asdict(x)`);
  - `super` only as the zero-argument call `super()` (never `super(A, self)`, and the name is not passed around), and no
    attribute called `mro` (`Cls.mro()` lists a library class's real bases; the real C `datetime` among them would read
    the host clock);
  - no frame, code or traceback attributes, by pattern rather than by list: any attribute starting `gi_`, `cr_`,
    `ag_`, `tb_`, `f_` or `co_`, or ending `_code` or `_frame` (so `gi_code.replace(...)` is out too), except `status_code`, the one attribute of `HTTPException` that ends so;
  - no string annotations (`x: "Order"`), since a library may evaluate them as code later; `from __future__` is out
    by the `__` rule above;
  - no assignment to an attribute of an imported name (`math.orders = {}`, `Counter.store = {}`) or `del` of one;
  - the builtins `getattr`, `setattr`, `delattr`, `vars`, `globals`, `locals`, `eval`, `exec`, `compile`,
    `__import__`, `open`, `input`, `breakpoint`, `help` and `id` don't exist, and `type` takes one argument
    and refuses (TypeError) to return the type of a function, code object, frame, generator, coroutine or method,
    so no function can be rebuilt from parts;
  - `.format(...)` and `.format_map(...)` only on a string literal, whose replacement fields follow the attribute rules
    above (`"{0.name}"` is fine, `"{0.__class__}"` is not); f-strings are checked as ordinary expressions.

  At runtime, every allowed module a reader imports is a **read-only view** of the real one: it shows only public
  names, never a module (so `dataclasses.sys` and `random._os` are not there), and refuses attribute writes. Through it:
  - a library class (`Counter`, `Enum`, `UserDict`, `defaultdict`) is **the real class**, so what the library builds
    is what the reader imported: `isinstance(Counter("ab") + Counter("b"), Counter)` is true and so is
    `type(c) is Counter`. What keeps state off it is the runtime guard: the compiler turns every attribute store into
    `guard(target).name = value`, and the guard refuses (`TypeError`) a write to a library class or function, to a
    shared singleton, or to an instance of a library class (`C = Counter; C.store = {}`, `type(e).x = 1`,
    `Counter("ab").note = 1`). A reader's own classes, including its subclasses of library classes, stay writable and are
    loaded afresh with every copy and restart;
  - `from m import name` is settled by the import hook itself: `name` must be something the view shows, or one of the
    allowed submodules (`from collections import abc`, which is the view of `collections.abc`); anything else, such as
    `from json import decoder`, is an `ImportError`, so the real submodule can never be handed out through Python's
    fallback to `sys.modules`;
  - public module-level lists, dicts and sets are given as copies, and `decimal`'s shared context (`getcontext`,
    `setcontext`, `localcontext` and the named contexts) is left out; the harness resets that context at every load;
  - anything that evaluates a string the reader supplies as code, or builds a function from parts the reader supplies,
    is left out. `dataclass`, `namedtuple`, `typing.NamedTuple` and `Enum` stay: they build methods themselves but take
    only field names, which they check are identifiers, and escape tests cover them. Left out: `typing.get_type_hints`,
    `typing.ForwardRef`, `functools.singledispatch` and `singledispatchmethod` (which call `get_type_hints`
    underneath). Step 1 audits every allowed module for such paths, and each one found is left out of the view and
    gets an escape test.

  A helper (§3.4) passes the same checks and gets the same restricted builtins and guard as the entry file. It is handed to
  the file that imports it through a view as strict as the ones above: public names only (nothing that starts with `_`),
  never a module (so `util.json` and `util.sys` are not there, and `from .util import json` fails), no attribute writes
  (`util.x = 1` is a Compile Error, and an alias of it fails at run time), and never the real module, its `__dict__`,
  `__builtins__`, loader or `sys.modules`. The importing file's relative imports are the only ones allowed, and only with one dot.

  The real modules keep working as usual underneath. CI tries every known route past these rules (§6.1).

Verdict: **Compile Error**.

### 5.2 Wiring

The code and the canvas must agree. Before any test, the harness reads every SDK call it can see in the code (from the
`ast`: calls with literal names), and during the tests it checks every call it makes.

- `call`, `db`, `cache`, `publish` and `external` need an arrow from the calling part to the target, either direct or
  through proxies only (client → load balancer → server counts, server → queue → server does not).
- `@on(topic)` needs an arrow from the topic to the part.
- A schedule (`Every(..., call=("order_service", "expire_unpaid_orders"))`) needs an arrow from its scheduler part to
  a part running that service. A service or function that doesn't exist is a Compile Error (§5.1); a missing arrow is a
  Wiring Error.
- A contract function must be reachable from its client through the canvas.
- A name that is not a file of the right kind (`db("menu_cache")` when `menu_cache.py` is on a cache part) is an error.
- A call found only at runtime (a name built from data) that breaks these rules during a **hidden** scenario gives the
  combined hidden outcome of §7.2, not a Wiring Error: the reader's code chooses when to make it, so its file and line
  could carry a hidden input out. Only the static check and visible scenarios name the file and line.

Verdict: **Wiring Error**, naming the file, line, the call and the missing arrow, and highlighting the two parts.

### 5.3 Correctness

The LeetCode part. Every part becomes a working in-memory version:

| Part | In-memory behaviour |
|---|---|
| Service | The file loaded as a module, **at least two copies**, called in turn (round robin), so state in Python globals is caught |
| Store | Real tables with the declared key, indexes and uniqueness; `transaction()` rolls back on an exception: it undoes only this transaction's own writes that no other frame has since changed (a row a called service deleted or updated after the write stays as that service left it) |
| Cache | Real TTL on the virtual clock, real eviction at `max_items` |
| Topic | Messages wait until the test delivers them (§5.3.1); at-least-once topics may deliver a message twice in hidden tests |
| External | The problem's mock, scriptable by the test (a declined card, a timeout) |

Each test is a **scenario**: a list of steps written by us (§8.2). **Every scenario starts from a fresh world**: empty
stores, caches and topics, the clock at its start, the id seed and `random`'s generator reset, and every service module loaded
again. So a
scenario passes or fails the same way alone (Run, visible only) as among the hidden ones (Submit). Example:

1. `place_order("c1", "r1", [burger x2], "k1")` → expect `{status: "paid", total: 25.0}`, remember it as `o1`.
2. `deliver()` → every waiting message is handled.
3. expect external `push.send` called once for `c1`.
4. `place_order(..., "k1")` again (a client retry) → expect the same `o1.id`, and `payments.charge` still called once.

Runtime checks:
- A contract function's return value must match its declared type: the problem's record types list required fields and
  their kinds (`Order` must have `id: str`, `status: str`, `total: number`). Extra fields are fine.
- An uncaught exception that is not a `UserError` is a **Runtime Error** with the Python traceback (only the reader's
  frames) in a visible test; in a hidden test only the verdict and the test's title (§7.2).
- Limits are **counted, not timed**, so the browser and the server give the same verdict on any machine: executed
  lines of the reader's code (a trace hook installed only on frames of the reader's modules, so the harness runs at
  full speed), with a budget **per scenario** (`LINES_PER_SCENARIO`) and one **per submission** (`LINES_PER_SUBMISSION`,
  far less than scenarios x the per-scenario budget), 10,000 SDK calls per scenario and call depth 20. Over the
  per-scenario budget: **Time Limit Exceeded** on that scenario. Over the per-submission budget: **Time Limit
  Exceeded** for the submission as a whole, naming no test ("the tests together ran more than 2,000,000 lines"),
  whichever scenario was running, so a correct but heavy design is never told that a hidden test is wrong. The two budgets are set in step 1 (§11) by
  measuring the trace hook on the VPS: the whole submission budget must run in at most a third of the wall-clock
  backstop, so a design inside the budgets never meets the backstop. A starting point to measure against: 200,000
  lines per scenario, 2,000,000 per submission. Memory: 256 MB of WebAssembly memory per submission, measured on a
  worker that starts fresh for every submission (§6.1), so earlier readers' memory never counts; over it:
  **Memory Limit Exceeded**, naming the scenario that was running. WebAssembly memory never shrinks, so the mark is
  for the whole submission: memory a design leaks in one scenario still counts in the next. Submit therefore runs the
  visible scenarios first, in the same order as Run, so a visible test's memory outcome is the same in both; only
  hidden ones (which come after) can be pushed over by what earlier scenarios left, and the reference designs of each
  problem must peak well under the limit (§8.4).
- Runtime Error, a scenario's Time Limit Exceeded, Memory Limit Exceeded and Judge Timeout (below) are reported as such
  for **visible** tests only. A hidden scenario that fails in any way, including running out of memory or meeting the
  backstop while it runs, gives the combined hidden outcome of §7.2, because the reader's code can choose to fail in
  one of these ways on a given input.
- A **wall-clock backstop** of 30 s per submission catches what the counts cannot (a slow built-in such as sorting a
  huge list counts as one line). It ends the run with **Judge Timeout**, a separate verdict ("cut off by the time
  limit; long built-in work on big data is the usual cause"), never with Time Limit Exceeded; during a hidden scenario,
  with the combined hidden outcome instead (above).

Verdict: **Wrong Answer** (test title; for a visible test also the step, the input, what was expected and what came
back), **Runtime Error**, **Time Limit Exceeded** or **Memory Limit Exceeded**.

#### 5.3.1 Scenario steps

| Step | Meaning |
|---|---|
| `call` | Calls a contract function as a given client app, with arguments; `as` names the result for later steps (`$o1.id`) |
| `expect` | On the last result: a partial match (`{status: "paid"}`), a type (`"$str"`), or an error code (`{error: "payment_failed"}`) |
| `deliver` | Delivers waiting messages until none are left (handlers can publish more), at most 1,000; a `UserError` from a handler (or from a schedule during `advance`) is recorded in the step's `userErrors` and the step carries on |
| `advance` | Moves the virtual clock (`"10m"`): TTLs expire, schedules fire (at most 1,000 runs per step; after that the schedules jump past the end of the step and the result carries a harness note, which is not the reader's failure) |
| `fault` | Scripts the next behaviour of an external mock, makes a topic deliver twice, **flushes every cache**, **restarts every service** (module globals reset; the services load again in the same order as at the start of the scenario), or **makes a store or a cache fail** for the next calls (below) |
| `expect_external` | How many times an external function was called, optionally with matching arguments |
| `expect_query` | Calls a contract read function and compares, for checks like "the history shows every status in order" |

Flushing caches and restarting services are how **durability** is tested: data that only lived in a cache or a global
is gone after the fault, and the next `expect` fails.

**A part that fails in the middle of a request.** `{ "fault": { "fail": "<part>", "with": "error" | "timeout", "calls": N } }` makes the next N SDK calls
from the reader's code to that part (a store or a cache) raise **inside the reader's code**, as a client library does when a database or a cache is down, so a
retry or a fallback is really run. `calls` defaults to 1.

- `"error"` raises `katta.Unavailable`; `"timeout"` raises `katta.Timeout` and also adds the part's timeout (`PART_TIMEOUT_MS`: 250 ms for a cache, 1000 ms for a
  store, teaching numbers like §7.3) to the request's measured time. Both are subclasses of `KattaError` (§4).
- The failing call never reaches the part: nothing is read, stored or counted by it. Which calls can fail: every `db(...).Table.op(...)`, the start of a
  `transaction()` (a commit or rollback of one already started cannot fail), and `get`, `set` and `delete` of a cache. `db("x")` itself, which only looks the store
  up, does not. A wiring error is still raised first, so a missing arrow is a Wiring Error, whatever is scripted.
- Faults are counted **per part**, in the order the steps were written, and are gone when the scenario ends (a new world per scenario). A fault no call uses is
  not an error.
- The part is a part's name (`link_cache`), or `"$cache"` / `"$store"`: **the first cache / store a call reaches** after the step, fixed by that call and kept
  for the rest of its N calls. So one test fits every design, because readers name their own parts. A name that is no store or cache is a harness error, not a pass.
- **The result says which call failed.** The step result of a request that ran under a fault carries `fault: { part, with, call, n }` (`call` is what was asked,
  `cache.get` or `db.Links.insert`; `n` counts the failures of this fault step, from 1), and, when a timeout was among them, `timeMs`. When the problem lists a route for the
  function, the step also carries `request: { label: "GET /links/abc", status: 200 }`. A visible test that fails after a failure says it in plain words:
  `while link_cache timed out on cache.get, GET /links/abc answered 500 (expected 200): Timeout: ... (redirect_service.py line 5)` for an exception the code did not
  catch, and `while link_cache timed out on cache.get, <the usual message>` for a wrong answer. A hidden test keeps §7.2.
- **An error or a result.** `{ "expect": { "error": "$any", "orOk": true } }` also accepts a call that succeeded, for a call that a correct design may or may not
  fail (one that retries inside). A name given to such a call with `as` stands for its result when there was one; when it failed, any field of it matches anything,
  so a later `"$name.code"` is checked only when there was a result.
- **An error is an allowed answer.** Right after a call in which a part was made to fail, `{ "expect": { "error": "$any" } }` accepts any failure of that
  call, an uncaught exception included (a server answers it with a 500), so a test can go on to the retry. It does not apply to a call that no fault touched, to a limit, or to
  a test that expects another code. `{error: "$any"}` needs no listing in `http.errors`.
- **Profiles.** A run in which a part was made to fail does something else than an ordinary run (a fallback read, a retry), so it is left out of the profiles
  of §5.4, and its events with it.

```json
{ "id": "open-while-the-cache-times-out", "title": "A link still opens when the cache times out",
  "steps": [
    { "call": "create_link", "args": ["https://example.test/a", "", 0, "k1"], "as": "l" },
    { "fault": { "fail": "$cache", "with": "timeout" } },
    { "call": "open_link", "args": ["$l.code"] },
    { "expect": { "url": "https://example.test/a" } }
  ] }
```

### 5.4 Trace

While the correctness stage runs, the harness records what each contract function and handler actually did, per call:
every live call (to which part, which function), every store read and write (which table, by key, by index or by full
scan), every cache get, hit or miss, every publish and every external call, with the part that did it.

Averaging over a function's successful calls gives its **profile**. **Submit** averages over the visible scenarios and
over the hidden ones separately and keeps, for each function, the **more expensive** of the two. So code that takes a
cheap path only for the published inputs (`if restaurant_id == "r1": return cached_menu`) is judged on what it does
for the inputs it hasn't seen. **Run** knows only the visible scenarios, so its scale results are labelled an
estimate ("Submit also measures your code on hidden inputs"); its correctness results are exact. Judge-file validation
checks at startup that the visible tests call every contract function at least once. Example:

```
place_order  @ order_service:  1 x external payments.charge
                               1 x orders_db read (unique index)    1 x orders_db write
                               1 x publish order_events  →  on_order_event @ notifier: 1 x external push.send
get_menu     @ menu_service:   1 x menu_cache get  (miss → 1 x menus_db read by key)
```

- **Every** cache `get` is recorded as **one cached read**, whether it hit or missed in the test, so hits seen in a
  test (an earlier step warmed the cache) never lower the profile on top of the hit ratio. The store read behind it is
  learned from the misses: a `get` that missed, followed in the same call by a store read, shows which store and how
  many reads a miss costs. Every scenario starts cold, so each cached function misses at least once. The scale
  stage then uses the **problem's** hit ratio for that function (`functions[].hitRatio`, §8.1), never the cache's
  `hitRatio` setting on the canvas: like traffic, how cacheable the data is belongs to the problem, not to the reader.
  A cache only counts when some trace reads it and some trace fills it (any traced `set` on it, from any
  function, handler or schedule), and its own settings limit what it earns: the hit
  ratio used is the problem's `hitRatio` x min(1, `max_items` / the function's `workingSet`) x min(1, `ttl_seconds` /
  the function's `ttlFullSeconds`), where the TTL used is the shortest of the file's `ttl_seconds`
  and every `ttl=` passed to `set` on that cache in any trace (so a short TTL set by a handler counts too), **except a set that stores "not found"**: one made after
  a missed `get` and a store read that found nothing (None or an empty list) with no write since. Its ttl is how long a miss is remembered, not how long data lives, so a
  60 s "not found" next to an hour-long link does not scale the hit ratio by 60 s, no TTL at all counts as 1, and no `max_items` (no size
  limit) counts as 1. Functions sharing one cache share its `max_items` in proportion to their `workingSet`s. So `Cache(ttl_seconds=1,
  max_items=1)` earns almost nothing, and a cache sized for the working set earns the problem's full ratio.
- **Scheduled functions** are traced when an `advance` step makes their schedule fire.
- Every contract function has a profile (a visible test calls each one successfully, §8.1). A reader's **handler or schedule that no
  scenario triggered** has none: it is charged nothing and the review shows a hint ("nightly_cleanup never ran in the
  tests, so its load is not counted"). A handler only runs when something publishes to its topic, and the publish is
  in the profile, so this only leaves out work the tests never caused.

### 5.5 Scale

The simulator (§3.3.3) gets **traffic per contract function** instead of one stream. **Every pass routes all the
functions together** (a database used by `get_menu` and `place_order` is judged on their combined load); latency and
paths are then read **per function** from that one pass.

- **Traffic** comes from the problem, never from the client part's settings, so a reader cannot pass by setting the
  client to 1 request a second. The same goes for cache hit ratios (§5.4). Each contract function gets `peakRps x share`.
- Each function's traffic flows from its client, through the proxies on the canvas, to the part that serves it, then
  follows its **profile**: each call, read, write and publish in the profile puts that much traffic on that part, and
  handlers' profiles run behind their topics. A gateway or load balancer sends a function only to the parts behind it
  that serve it (routing by function, like path routing).
- **Schedules** add traffic too: a schedule's rate (`Every(minutes=5)` is one run every 300 s) times its function's
  profile, so heavy work moved into a scheduler is still charged.
- Load on a part is the sum over all functions and schedules. Capacity, utilisation, autoscale, status and latency are
  the existing model's (§3.3.3), with settings clamped to the problem's caps (§8.3.1).
- **Latency per function** is the sum along its live chain (publishes and handlers don't add to it).
- **Full scans** cost `SCAN_COST` reads each (§7.3).

Tests (§8.3):

| Kind | Run | Passes when |
|---|---|---|
| `load` | traffic x `scale` (1 = the peak, 3 = a lunch rush) | no part overloaded, every function within its latency target, no queue backlog unless the test allows it |
| `stress` | traffic raised by binary search (≤ 24 runs) between the peak and **100 x the peak** until the first part overloads | the breaking point is at least `minHeadroom` x the peak. A design that holds 100 x is reported as "holds at least 100 x the peak" |
| `failure` | one run per **reader-provisioned** part on a request path, with **one unit of it removed**: one instance of a server, one replica of a database (or its primary, which a replica then replaces), one node of a cache or cluster. A part with a single unit is removed entirely, which is what a single point of failure means. Managed parts (no unit setting) are not removed. `each_zone` removes every part in a zone group instead. Clients and the problem's external services are never removed: the reader cannot add a second one, and how the design handles an external failing is tested in the correctness stage with a scripted mock fault (a declined or timed-out payment) | every function still has a path, and the `load` checks still pass at `scale` |

Verdict: **Doesn't Scale** (load and stress) or **Not Fault Tolerant** (failure), naming the function, the part and the
number ("place_order: orders_db is over 100 % busy at the peak").

A failing `each_part` test does not stop at the first weak part: it runs every part (the loop is done anyway, so no extra
simulation) and its message is the first part's sentence followed by the list, in canvas order: "place_order has no path
from api1 to orders_db when db is removed (it has no second unit). Every part whose loss breaks the design: db, notif
(each one alone stops place_order, on_order_event)". Its `parts` (the canvas highlight) are all of them. With one weak part
the text is unchanged, and an `each_zone` test still stops at the first zone.

The stress result is also the reader's **score** on an Accepted design: "Holds at least 40,000 req/s, 2 x the peak;
first to break: orders_db (writes)".

**What Submit shows of this stage.** Profiles include the hidden scenarios (§5.4), and reader code can make its work
depend on a hidden input, so exact numbers would carry hidden inputs out. On Submit every figure is therefore shown, and
stored, in fixed bands: how busy a part is as `under 70 %`, `70-100 %` or `over 100 %`; latency as within or over its
target; the stress score as the largest of 1, 1.5, 2, 3, 5, 10, 20, 50 and 100 x the peak that the design holds (and
that many req/s). Run uses the visible tests only, so it shows exact numbers, labelled an estimate. The review hints
(§5.6) are taken from the visible scenarios' traces only. Once a problem has enough Accepted submissions, the score adds "more than 80 % of
Accepted designs".

Limits: each scale test does at most `1 + 24 + parts on request paths` simulator passes (one for `load`, up to 24 for
`stress`, one per removed part for `failure`), each routing every function at once, O(functions x (parts + arrows));
with the canvas limits (200 parts, 400 arrows) and at most 12 contract functions that stays well under a second.

### 5.6 Review (hints)

Shown on every result, never changing the verdict:

- A `find` on a field with no index (with the table, file and line).
- A live call that the tests show could be a publish (nothing waits for its result).
- A cache that is written but never read, or read but never written.
- A service file serving functions for two different clients with very different traffic (split candidates).
- The simulator's own warnings (`SINGLE_POINT_OF_FAILURE`, `HOT`, ...), as today.

### 5.7 The HLD judge (a design with no code)

Added 2026-12-19 (owner: "for the HLD only judge, look at the current live tech.katta.cc judge"; then "take your calls").
tech.katta.cc judges a canvas with no code; this does the same here, with the code judge's own scale tests.

- **The caller says which (`phase`).** `judgeDesign` takes `phase: 'hld' | 'lld'`. `'hld'` is the design button: it always runs
  this judge, whatever files exist, needs no Python host (the browser can skip loading it), and says nothing about writing code
  (no "still to code" list). `'lld'` is the code button: it never runs this judge, so a part with no code is the Compile Error of
  §5.1, not a design verdict. With no `phase` the guess below applies, so old clients work. Any other value throws, as `mode` does.
  Every result carries the `phase` that was judged.
- **When (no `phase` given):** some part is described but not coded, or no part has code at all (a service equal to its template is not
  code; a canvas with no part that takes code, such as the callers a problem opens with, counts too, so it is a
  `Design Error` and not a Compile Error). A half-coded design with no descriptions keeps the code judge's Compile Errors ("x has no file yet").
- **Profiles:** each contract function's `hld` in the judge file (and `hldHandler` for a topic's consumers): what the
  reference solution does per call, by kind (`read`, `write`, `cget`, `cset`, `publish`, `external`), cold (no hits).
  Generated by `backend/scripts/hld-profiles.js` from the reference's traces; `test/judgeHld.test.js` fails when a
  stored profile no longer matches.
- **Laid over the canvas** (`judge/core/hld.js`): a function enters at its client, goes through proxies and CDNs to a
  compute part (the one that reaches what the profile needs, then one no other function took, then canvas order; a hint
  names the pick), and its reads, writes, cache gets, publishes and outside calls land on what that part reaches (split
  evenly over parts side by side; reads behind a cache miss when it reaches a cache). A topic's consumers each get
  `hldHandler` per message. Hit ratios are the problem's own.
- **Tests:** the scale stage of §5.5 unchanged (`scaleStage.scaleFromProfiles`): load, stress, failure, chaos, generic.
- **Verdicts:** `Design Error` (a function's work has nowhere to go: no client, no server, no database, no queue, no
  consumer, no outside service; every problem listed in `errors`) → `Doesn't Scale` → `Not Fault Tolerant` →
  **`Design Accepted`**. Never `Accepted`: Accepted means working code, so a Design Accepted Submit marks nothing solved.
  The result carries `hld: true` and `toCode` (the parts still to code); Submit stores both.
- **Limits:** it judges the shape and size of a design, not its logic: a mistake that lives in code (a scan, a skipped
  cache, a lost write) passes here and fails the code judge.

### 5.8 A Run with endpoints not written yet

This is for a problem whose functions all have `http` (§3.1, §8.1), when the reader presses Run on the code (`phase: "lld"`). Submit is not changed:
an endpoint that is not written is a Compile Error. Problems without `http`, and a Run that names no phase, behave as they always did.

- **Not written** means: no file serves the endpoint, or the function that serves it has only a docstring, `pass` or `...` in its body. Python
  reads this as a fact of each def (`empty`, `python/_kinfo.py`); the JS never guesses it. On Submit an empty body is a Compile Error
  (`contract_empty`: "has no code yet").
- **What still stops the run:** Compile and Wiring errors about code that is written. A part counts as *used* when a written endpoint reaches it by
  a literal name in the files' facts: its service, then every `call`, `db`, `cache`, `publish` and `@on` name those files use, the handlers of a used
  topic, and the schedules that run a used service. A missing file, a file still on its template, or a file with no table, no `Cache(...)` and so on for
  a part that is *not* used does not stop the run, and a part that is not used is not loaded. `endpoint not served`, and the wrong parameters of a
  function with no body, are not errors here. A syntax error never waits.
- **What runs:** every visible correctness test that calls written endpoints only; the others are `skipped`, and the scale stage does not run.
  If anything that ran failed, the verdict is that failure, as today. If nothing failed, the verdict is **`Incomplete`** (stage `run`, and a
  message that names the endpoints still to write). `Incomplete` is a Run-only verdict: it is not in the list a Submit may store.
- **`endpoints`** is on every lld result of such a problem, Submit and complete ones too:
  `[{ name, method, path, state, passed, total }]` with `state` one of `not_written`, `passed`, `failed`, `not_tested`. Only visible tests are
  counted (§7.2: a hidden test can never change it). A test counts for every endpoint it calls. A test that did not run counts in `total` and not
  in `passed`; a written endpoint is `not_tested` only when none of its tests ran, `failed` when one that ran did not pass.

### 5.9 Try an endpoint

`tryEndpoints(host, { judge, canvas, files, lookup, steps, options })` (`core/try.js`) is for the page's "Try an endpoint" panel. It is not a test and
never a verdict, and the server never runs it. The page sends all its steps (at most 50) every time, and the whole session is replayed in a fresh
world, so the same steps always give the same answers.

- **Steps:** `{ request: { endpoint, args } }`, `{ advance: "2h" }`, `{ fault: "flush_caches" }`, `{ restart: true }`; the clock, the cache flush
  and the restart are the scenario runner's own.
- **Checks first:** the files are compiled and wired as in §5.8, so endpoints not written do not stop the written ones. Then it returns
  `{ ok: false, stage: 'compile' | 'wiring', errors }` (the errors of Run) or `{ ok: true, steps }`.
- **A request** gives `{ type: 'request', endpoint, method, path, status, body, error, problems, route, reads, writes, cacheHits, cacheMisses, log }`.
  The status is the contract's on success, an `HTTPException`'s own, the contract's for the code of a `UserError` (else 400), or 500 for a crash
  (`error` has the type, message, file and line). An endpoint not written is 501 ("not written yet"). Arguments are checked against the parameter
  types before anything runs: a wrong or missing one is a 422 that names the field. `problems` holds the payload check of §5.3 (the answer is still
  shown beside it), an error status that is not the contract's, and any wiring rule the request broke. `route` is the part ids from the client through
  the load balancers to the server, then the stores, caches and other parts it touched, each once. Copies of a service take turns, as in the tests.
- **Limits:** the line and SDK-call limits are for the whole session. The step that hits one says so (`TimeLimitExceeded`) and every step after it is
  `skipped`. A crash or an error in one step does not stop the next.

## 6. Where it runs

| | **Run** | **Submit** |
|---|---|---|
| Where | The browser, in a Web Worker | The server, in the separate `judge-runner` process (§6.1) |
| Tests | Visible only | All, hidden included |
| Cost to us | Nothing | One judge slot, usually a few seconds (30 s at most) |
| Saved | No | Yes (§9.2), and Accepted marks the problem solved |
| Trusted | No (anyone can change their browser) | Yes |

- **One engine everywhere: Pyodide**, the Python interpreter compiled to WebAssembly, pinned to one version. The
  browser and the server run the same harness: the in-memory parts, the scenario runner, the checks and the simulator are plain
  JavaScript with no Node-only APIs, and the Python side is only the `katta` SDK, a thin layer that forwards each SDK
  call to them. That code lives in `backend/judge/core/`; the frontend copies it
  at the API commit pinned in its `.api-ref` (the pattern the old frontend used for its judge).
- **Determinism:** `new_id()`, `now()` (and `datetime`'s clock), `random`, the hash seed (`PYTHONHASHSEED`) and the
  round-robin order are fixed. Memory addresses can differ between the browser and the server, so nothing a reader
  sees depends on them: `id` is not a builtin (§5.1), every class a reader's code creates, at load or later inside a
  function, gets a default hash and `repr` from a counter in creation order when it doesn't define its own, and the SDK's records hash by value. The
  CI determinism test (§8.4) iterates a set of reader objects. So the same submission always
  gets the same verdict in the browser and on the server.

- **What is guaranteed, and against whom.** Two kinds of promise. **Hard:** no reader reaches the server, the network,
  another reader's data, the hidden tests or the verdict. That rests on the operating system and the supervisor
  (§6.1), not on Python. **Fair:** the line counts, no state shared between service copies or kept across a restart,
  and the same verdict in the browser and on the server. These hold for ordinary code by the rules of §5.1 and this
  section. Code written to get round them on purpose (state hidden in a library object's attributes, behaviour that
  hangs on memory addresses of functions or classes) cheats only its own author, so it is out of scope: each such route
  we learn of becomes a CI escape test and a calibration wrong design (§8.4), and the submission behind each Accepted mark
  keeps its files (§9.2), so it can be checked. Memory addresses are in practice the same in both places, because the same Pyodide build
  runs the same Python in the same order (the browser and the server differ only in JavaScript), and the CI
  determinism test checks a set of reader functions and classes as well as objects.

### 6.1 The sandbox (server)

The reader's code is untrusted. Node's worker threads and `vm` are not security boundaries, and Python import
blocklists can be got round (`__subclasses__()`, the built-in importer), so **the boundary is the operating system,
not the interpreter**:

- **Separate processes, `judge-runner@1` (and `@2`),** not part of the API process: a systemd template unit, one
  instance per judge slot (`JUDGE_WORKERS`, default 1 on a single-CPU VPS, at most 2). systemd runs each as its own user with **no
  secrets in its environment** (no `DATABASE_URL`, no session secret), **no network** (`PrivateNetwork=yes`,
  `IPAddressDeny=any`), a read-only file system (`ProtectSystem=strict`, `ProtectHome=yes`, `PrivateTmp=yes`,
  `NoNewPrivileges=yes`), a system-call filter (`SystemCallFilter=@system-service`, minus `@mount`, `@privileged`,
  `@raw-io`), `MemoryMax=` and `CPUQuota=`, all **per instance**: an instance judges one submission at a time, so
  runaway memory or a crash can only end that reader's own submission. `MemoryMax=` (1 GB) is a last resort; the
  limits below catch memory first. The API sends an idle instance `{ canvas, files, judge }` over its Unix socket,
  `/run/judge-runner/<n>/sock` (systemd makes a directory per instance with `RuntimeDirectory=judge-runner/%i`, so
  stopping one instance never removes another's socket; the one writable
  path under `ProtectSystem=strict`; the socket's group is shared with the API's user, mode 0660; a path socket works
  across `PrivateNetwork=yes`, which only separates network and abstract sockets), and gets the result back; the runner never touches the database.
- **Inside an instance, two parts:** the **supervisor** (the main thread: the in-memory world, the scenario runner, the
  checks, the hidden tests and the verdict) and the **worker** (a worker thread with Pyodide and the reader's code).
  The reader's Python never shares an interpreter or a JavaScript scope with the hidden tests or the verdict. An SDK
  call from Python is a message to the supervisor, answered synchronously (`SharedArrayBuffer` and `Atomics.wait`); a
  scenario step is a message the other way, carrying only that call's arguments, and the supervisor checks the
  returned value itself.
- **The supervisor decides what runs, so it knows who is calling.** Its answer to a `call` message is either a result
  or "run function f of part X with these arguments"; the worker runs it and sends back "returned", and only then does
  the supervisor answer the original call. So the supervisor holds the stack of running parts itself: an SDK message
  carries no caller (any caller field is ignored), every wiring check (§5.2), count and profile (§5.4) uses the
  supervisor's stack, and a message out of order (a "returned" for a call it didn't start) ends the scenario as a
  Runtime Error ("the harness protocol was broken").
- **What escaping would buy.** The restricted Python of §5.1 keeps `sys` and the bridge out of reach on every route we
  know. If a new route is found, the code still reaches only the worker's own scope: it can change what its own
  functions return, which the tests judge like any return value, and switch off the line count (then the 30 s backstop
  applies), but it cannot read the hidden tests, write a verdict or change a check, a count or the scale result. Each
  route found is a bug in `backend/judge/core/` and gets an escape test.
- **Memory:** Pyodide's WebAssembly memory is created with a maximum a little above 256 MB, and WebAssembly memory
  never shrinks. After every step the worker's JavaScript (outside Python's reach) reports the memory size to the
  supervisor; once it has passed 256 MB the step is **Memory Limit Exceeded**, whatever the Python code did, so
  catching `MemoryError` hides nothing, and an uncaught `MemoryError` is reported as Memory Limit Exceeded, not as a
  Runtime Error. The worker thread's JavaScript heap is capped too (`resourceLimits`), and a worker that dies of it is
  Memory Limit Exceeded as well. **The supervisor's own data is counted too:** rows, cache values and published
  messages a reader stores live in the main process, outside the WebAssembly count, so each scenario has a budget of
  128 MB for them. The measure is the serialised length of each storing bridge message (a db insert, put, update or
  delete, a cache set, a publish), added up as bytes written and never taken off again on delete or eviction, which keeps
  it exact and cheap; past the budget the scenario is Memory Limit Exceeded. A single bridge message over 16 MB is
  Memory Limit Exceeded as well, before it is parsed (also when the step has already been stopped). Every size here is
  in bytes of UTF-8, not in characters.
- **Extra layers inside the worker**, on top of the supervisor split and the process boundary: before reader code
  loads, the worker removes `process`, `require`, `fetch`, `WebSocket` and other host objects from its JavaScript
  global scope (leaving only the message bridge), and the Python import hook blocks `js`, `pyodide`, `pyodide_js` and
  `ctypes`. The real allowed modules keep their own references to `sys` and `os` (`dataclasses`, `enum`, `typing` and
  `collections` need them); readers see them only through the read-only views of §5.1. The Python file system is
  Pyodide's in-memory one.
- **CI escape tests** try each known route out (the import hook, `__subclasses__()`, `BuiltinImporter`, `random._os`,
  `dataclasses.sys`, `__globals__`, `super(type(f), f).__getattribute__`, `super().__getattribute__`, generator and traceback frames, `str.format` field lookups, `gi_code.replace` with `type(f)(code, {})`, `singledispatch` on a string annotation, writing to an
  imported class, a helper's `__dict__`, `import *`, a private name or a module re-exported through a helper, writing to a helper, `typing.get_type_hints` on a string annotation, reaching `process.env`, opening a socket, reading `/etc`, reading the hidden tests and sending a
  verdict through the message bridge) and check that none of them reaches the network, the host's files, the hidden
  tests or a verdict; the systemd unit is checked with
  `systemd-analyze security`.
- **Reader files can't shadow the harness:** they are loaded as modules of a private package (`user.order_service`),
  never on the top-level import path, and names of the harness, `katta`, `contract` and the allowed standard library
  modules are reserved (a file named `katta.py` or `json.py` is a Compile Error).
- **Limits:** the counted limits of §5.3, 256 MB of WebAssembly memory and the 30 s wall-clock backstop per
  submission (one value everywhere; §5.3). The supervisor terminates a worker over the backstop (Judge Timeout, or the combined hidden outcome
  during a hidden scenario).
- **A fresh worker thread for every submission:** nothing a reader's code leaves in memory or in Python's state can reach the
  next reader, and the memory limit measures only this submission. One spare worker is started ahead, so readers
  don't wait for Pyodide to load (about 1-2 s).
- **The queue lives in the API (the `submissions` rows), not in the runner.** The API hands a submission over only
  when a runner instance is idle, so a handed-over submission starts at once and never waits inside the runner. An
  instance is the judge of whether it is idle, not the API's memory (which a deploy of the API loses while the runner
  keeps judging): an instance that is busy refuses new work with `busy`, and the API then puts the row back to `queued`
  without counting an attempt and tries again when that instance reports a result or after a few seconds.
- **Leases with an attempt id:** at hand-over the API sets the row to `running` with a new `attempt` id and
  `leaseUntil` 60 s ahead (twice the backstop). The runner returns the result with that `attempt` id, and the API
  writes it with an update that matches the row, `status: "running"` **and** its current `attempt`; the watchdog clears
  `attempt` when it puts a row back in the queue. So a result from an older hand-over is ignored, even one that arrives
  after its lease expired, and a submission's verdict is written once. A watchdog in the API runs every 15 s (and once at startup, which
  covers deploys) and puts any `running` row whose lease has expired back in the queue (the runner crashed, was killed
  at `MemoryMax`, or restarted). Each attempt records the API process that handed it over; the startup pass puts back
  the `running` rows of earlier API processes (their results would come back to a connection that no longer exists)
  without counting them as expiries, so a deploy never pushes a submission towards Judge Error. They are counted
  separately (`restarts`), and a row put back at startup a third time ends as Judge Error, so a result that crashes the
  API while it is written can't put the API in a restart loop. After a row's second counted expiry the submission ends as **Judge Error** ("please submit
  again"). Every re-run uses the judge loaded at that moment, and `judgeVersion` records it.
- **Order of checks on Submit:** first a known `(userId, clientId)` returns the existing submission (a retried request
  must get the id it can poll) if its problem is the one in the URL, and `409 { error: "client_id_reused" }` if it is
  another problem's, then the one-pending check, then the waiting-count check, then the rate limits (§10). The rate
  limits are a per-reader counter (minute and day windows) that only an inserted submission increments, so a retried,
  pending or refused request never uses up the reader's quota; they are checked in the handler, not as middleware.
- **Fair queue:** each reader can have **one** submission `queued` or `running` (every such row counts, whatever its
  lease); another Submit meanwhile gets
  `429 { error: "submission_pending" }`. The database enforces it, so two Submits sent at once can't both get in: such
  rows carry `pending: true` (removed when the row is done), with a unique index on `userId` limited to them; the
  insert's duplicate-key error becomes the same `429` when it is on that index; on the `(userId, clientId)` index it
  means a retry raced the first request, so the API reads that submission and returns it (or `409 client_id_reused`
  for another problem's). At most 10 readers wait in all (a soft limit: a count before
  the insert, so Submits arriving in the same moment can take it a few over, which only lengthens the wait); beyond that, `503 { error: "judge_busy" }`
  with `Retry-After`. Submissions are judged in the background (§10), so no HTTP request waits for the queue.

### 6.2 The browser

- The frontend self-hosts the pinned Pyodide build (about 10 MB, cached after the first load) and starts it only when
  the editor opens. Every Run gets a fresh Web Worker, as every Submit does on the server, so memory left by an
  earlier Run never counts; one spare is kept loaded so Run doesn't wait.
- Run never calls the API, so it works signed out and costs nothing.
- The limits are counted inside Python (§5.3), and in the browser the supervisor's code runs in the same Web Worker as
  Pyodide, so SDK calls are plain function calls: the page needs no `SharedArrayBuffer` and no cross-origin isolation
  headers (which would break the Google sign-in popup). The split of §6.1 is not needed there: Run judges only visible
  tests and decides nothing, and the reader can change anything in their own browser anyway. As a backstop the page ends the Web Worker after 60 s and says
  Run was cut off on this device; Run never decides a verdict, Submit does.

## 7. Numbers and rules the judge uses

### 7.1 Verdicts, in order

`Compile Error` → `Wiring Error` → `Runtime Error` / `Wrong Answer` / `Time Limit Exceeded` / `Memory Limit Exceeded`
→ `Doesn't Scale` → `Not Fault Tolerant` (the failure tests, then the chaos tests, §8.10) → **`Accepted`**. A Run with endpoints not written (§5.8) whose tests that ran
all passed is `Incomplete` instead, and only in Run. Apart from these, `Judge Timeout` (the wall-clock backstop
outside a hidden scenario, §5.3) says the run was cut off, and `Judge Error` (§6.1, the runner failed twice) asks the reader to submit again.

### 7.2 What is shown for a hidden test

Its title and the stage's message ("Retrying place_order charged the card twice"), not its steps or inputs. The title
is the lesson; the inputs would let readers write code for the test instead of for the problem. So nothing a reader's
code can print or raise reaches them from a hidden test: `log` output, exception messages, exception types (a reader can
name a class after the input), file and line numbers (a reader can pick the line from the input) and returned values
are all dropped. This holds in the stored submission as well as in the response.

Even the kind of failure is a signal a reader's code controls (it can crash on one input and loop on another), so for
hidden **correctness** tests the result is one combined outcome: **Wrong Answer** with the title of the **first**
hidden test that failed, whatever went wrong in it (an exception, a wrong value, its line budget, memory or the wall-clock backstop), and no
count of how many hidden tests passed (the stored and returned `passed` and `total` count visible tests only), and the
run time (`ms`) is never shown. Everything else a Submit shows also comes from a small fixed set: the
per-submission line budget (Time Limit Exceeded naming no test, §5.3) and the scale stage's bands and first part to
break (§5.5). So each Submit tells a reader one outcome out of a few hundred at most, and the submit limits (§10) cap
how many they get. LeetCode accepts the same.

### 7.3 Constants (teaching numbers, labelled as such)

- `SCAN_COST = 100`: a full scan costs as much as 100 indexed reads.
- Services run as 2 copies in the correctness stage.
- Latency targets, `peakRps`, shares and `minHeadroom` come from each problem.

## 8. The problem's judge file

`content/judges/<slug>.json`, one per problem, read at startup and validated like the other content (a bad file stops
startup, naming the path). The public part is served by `GET /problems/:slug/judge` (§10); hidden tests never leave
the server.

### 8.1 Contract

```json
{
  "format": 1,
  "version": 1,
  "language": "python",
  "types": {
    "OrderItem": { "item_id": "str", "price": "number", "qty": "int" },
    "Order": { "id": "str", "customer_id": "str", "status": "str", "total": "number" },
    "MenuItem": { "item_id": "str", "name": "str", "price": "number" },
    "Menu": { "restaurant_id": "str", "items": "list[MenuItem]" }
  },
  "clients": [
    { "id": "customer_app", "title": "Customer app" },
    { "id": "courier_app", "title": "Courier app" }
  ],
  "functions": [
    { "name": "get_menu", "client": "customer_app", "params": ["restaurant_id: str"], "returns": "Menu", "share": 0.70, "latencyMs": 200, "hitRatio": 0.95, "workingSet": 50000, "ttlFullSeconds": 300 },
    { "name": "place_order", "client": "customer_app", "params": ["customer_id: str", "restaurant_id: str", "items: list[OrderItem]", "idempotency_key: str"], "returns": "Order", "share": 0.10, "latencyMs": 500 },
    { "name": "get_order", "client": "customer_app", "params": ["order_id: str"], "returns": "Order", "share": 0.20, "latencyMs": 200, "hitRatio": 0.5, "workingSet": 200000, "ttlFullSeconds": 30 }
  ],
  "traffic": { "peakRps": 20000 },
  "externals": [
    { "name": "payments", "doc": "charge(customer_id, amount, idempotency_key) -> {ok, payment_id}; declines when scripted", "mock": "payments" }
  ],
  "templates": { "service": "...", "schema": "..." }
}
```

- `share`s add up to 1 within 1e-9 (here 0.70 + 0.10 + 0.20, which is not exactly 1 in floating point). `hitRatio` is how often that function's cached reads hit, used by
  the scale stage (§5.4); without it a cached read is treated as a miss. `workingSet` (how many keys the function's
  reads touch) and `ttlFullSeconds` (the TTL from which entries live long enough to earn the full ratio) come with it,
  and scale it down for a cache that is too small or expires too soon. `idempotent: true` marks a function that is safe to retry (§8.9).
- A function may carry an optional `"http": { "method": "POST", "path": "/links", "status": 200, "errors": [{ "code": "alias_taken", "status": 409 }] }`:
  the endpoint a reader may serve it as (§3.1). The method is one of GET, POST, PUT, PATCH, DELETE; the path starts with `/` and
  every `{name}` in it is a parameter of the function; two functions never share a method and path; `status` is the success
  status (2xx); and every error code a correctness test expects from the function must be listed with its status. The public
  judge serves it with the function. When a test expects `{"error": code}` and the code raised `HTTPException`, its status must
  be the listed one, or the test is a Wrong Answer that says both; a `UserError` has no status and passes.
- Every contract function must be called **successfully** (returning a value, not a `UserError`) by at least one
  visible test, so it always has a profile (§5.4); validation names a function that isn't.
- Every function a test calls must be in `functions`, and every type a function names must be in `types` or be one of
  `str`, `int`, `number`, `bool`, `list[...]`, `dict`; validation names the path otherwise. A client part on the canvas
  says which of `clients` it is with its node field `app` (§9.1).
- `externals[].mock` names a mock shipped with the harness (`backend/judge/core/mocks/`), so mocks are reviewed code,
  not content.

### 8.2 Correctness tests

```json
{ "id": "pay-and-store", "title": "A paid order is stored", "hidden": false,
  "steps": [
    { "call": "place_order", "args": ["c1", "r1", [{ "item_id": "b", "price": 12.5, "qty": 2 }], "k1"], "as": "o1" },
    { "expect": { "status": "paid", "total": 25.0 } },
    { "fault": "restart_services" },
    { "call": "get_order", "args": ["$o1.id"] },
    { "expect": { "id": "$o1.id", "status": "paid" } }
  ] }
```

### 8.3 Scale tests

```json
[
  { "id": "peak", "kind": "load", "scale": 1 },
  { "id": "lunch-rush", "kind": "load", "scale": 3, "hidden": true },
  { "id": "headroom", "kind": "stress", "minHeadroom": 2 },
  { "id": "one-down", "kind": "failure", "remove": "each_part", "scale": 1 },
  { "id": "zone-down", "kind": "failure", "remove": "each_zone", "scale": 1, "hidden": true }
]
```

Leave `scale` out to get exactly these five as the generic defaults (§8.9).

### 8.3.1 Capacity caps

Traffic and hit ratios come from the problem (§5.4, §5.5), and so does **how big a part may be**. Without a cap, a
design could pass anything by setting 1,000 replicas. Each judge file has

```json
"caps": { "instances": 40, "maxInstances": 40, "replicas": 5, "shards": 8, "nodes": 12, "partitions": 64 }
```

and the scale stage clamps each part's settings to them (a hint names every setting it clamped). **Managed parts**
(whose model has no capacity, such as functions or a managed key-value store) get a capacity for judging from
`caps.managed`, in requests a second per block (`"managed": { "function": 3000, "key-value": 40000 }`); a managed block
the problem leaves out stays unlimited. So a design built only from managed blocks still has a breaking point. The caps are chosen per
problem so the reference design fits with room to spare and the wrong designs (§8.4) still fail. A price per part and
a budget test come later (§12); then the score can also show what the design costs.

### 8.4 Calibration (CI, every problem)

Each problem ships a **reference design** (canvas + files) and a few **wrong designs**, each with the verdict and test
it must get. The reference is **content that readers are served** (`content/solutions/<slug>.json`, `GET /problems/:slug/solution`, API-DESIGN 3.1.2) and the calibration tests read it from that file, so
one copy exists and CI keeps proving that what is served is Accepted; the wrong designs are test code and are never served. CI runs the judge on all of them (the old lab's calibration rules, kept):

- The reference is Accepted with no warning, within the caps, and its stress score is at least `minHeadroom`.
- Every wrong design that should fail on scale still fails with every setting at its cap.
- The starting design (templates only) fails.
- Every wrong design fails with exactly its expected verdict and test. Typical ones: orders kept in a Python dict
  (Wrong Answer on `restart_services`), orders kept on an imported class (Compile Error, §5.1), the same through an
  alias (`C = Counter`; a Runtime Error from the guard, §5.1), no idempotency key check (hidden retry test), `find` without an index (Doesn't
  Scale), one database without replicas (Not Fault Tolerant), a missing arrow (Wiring Error).
- The same submission twice gives the same result, in Node and in the browser build (Run's visible-only results),
  including code that iterates a set of its own objects, makes unseeded `random.Random()` instances and reads
  `datetime.now()`.

### 8.5 Where step 2 differs from the text above

What was built in step 2 (`backend/judge/core/judge.js`, `backend/models/Judge.js`), where it is not word for word what
§5 and §8 say:

- **The file's shape.** Correctness tests are the top-level array `correctness` (each with an optional `hidden` and its
  `steps`) and scale tests the top-level array `scale` (§8.3, with an optional `title`; a hidden one shows its `title`,
  or its `id` when it has none). `GET /problems/:slug/judge` returns them as `tests.visible` (in full) and
  `tests.hidden` (`{ id, title }` only), as §10 says.
- **The entry point** is `judgeDesign(host, { judge, canvas, files, mode, lookup, options })`: the engine host and the
  components lookup (id to `{ role, block }`) are arguments, `canvas` is the parsed canvas and `files` the files document.
  It accepts the public judge for Run and needs the full one for Submit.
- **Described, not coded.** Run and Submit both use the HLD judge (§5.7), which names every part still to code (`toCode`).
- **Hidden tests after a visible failure.** They are not run once a visible test has failed, so `hiddenPassed` is
  `false` then, and always in Run (Run never runs hidden tests).
- **A UserError the test does not look at** is a Wrong Answer: a call that ends in a `UserError` must be followed by an
  `expect` (`{ "error": "<code>" }`) or the next step, or the end of the test, fails it. Otherwise a test could pass
  without checking what it was meant to check.
- **External services** on the canvas are not tied to a name: `external(name)` is allowed when the calling part has an
  arrow to any part with the `sink` role (§5.2).
- **Client reachability** of a contract function passes through proxy parts and edge caches (a CDN); a call between
  services passes through proxy parts only.
- **Parts sharing a file:** a call is allowed if any part running that file has the arrow; a service calling its own
  file needs none.
- **The data pipeline** has no file (it is a fan-out part but declares no message type), so it is not given a `file`.
- **Declarations under a branch.** Defs, imports and rebinding of SDK names are read through module-level `if`, `try`,
  `with` and loops (not into function or class bodies). `Cache(...)`, `Topic(...)` and `Every(...)` are counted only
  when they are direct top-level statements, so a file that runs exactly one of two in an `if`/`else` is not refused as
  having two, and a file whose only one is under a branch is not told it has none; whether such a file ends up with
  exactly one is left to the run-time check. Likewise two defs of a contract function in the arms of one `if` are
  alternatives, not a duplicate (a def in two files always is).
- **Numbers in `expect`** match within a relative 1e-9 (absolute 1e-12 near zero) when either has a fractional part, so a reader's
  floating-point sum (0.1 + 0.2 for 0.3) is not a Wrong Answer. Two whole numbers are compared exactly (a timestamp one
  second off is wrong), and so is everything else. A call that ended in a UserError is Wrong Answer unless the test's
  `expect` has an `error` key, whatever else it says (`$dict`, `$any`, `{}`).
- **A step's kind** is one shared rule (`judge/core/steps.js`) for the validator and the runner: a step with
  `expect_query` is an `expect_query` (it carries its own `expect`), whatever the order of its keys.
- **Scale tests** are run since step 3 (§8.6): a design that passes correctness is `Accepted` only when its scale tests pass too.
  `passed` and `total` still count visible correctness tests only. A runtime Wiring Error in a hidden test collapses to
  Wrong Answer like any other hidden failure (§7.2).

### 8.6 Where step 3 differs from the text above

What was built in step 3 (`backend/judge/core/{simModel,profiles,scale,scaleTests,review,scaleStage}.js`, the trace in
`engine.js`), where it is not word for word what §5.4 to §5.6 and §8.3 say:

- **One shared model.** The simulator's capacity, busy figure, queueing factor, status and single-point-of-failure rules moved from
  `services/simulator.js` into `judge/core/simModel.js`, which both call, so the frontend copy of `core/` is self-contained and the two
  cannot drift. The simulator's numbers did not change.
- **The entry point** needs the full components lookup (`role`, `block`, `model`, `defaults`, `propsByKey`), not only `{ role, block }`
  (§8.5). `GET /components` does not carry the capacity model yet; the browser's Run (step 6) needs it. The result of a design that
  passed correctness has `scale: { estimate, bands, tests, score }` (`estimate` true on Run, `bands` true on Submit), `stage: "scale"` and
  `parts` (the part ids to highlight) on a scale failure, and its hints appended to `hints`.
- **`update_if`** counts as a write in the trace (it was a read), because it changes the row.
- **Calls to the part's own file** add no request or invocation: they are one process (§5.2).
- **What a miss costs** is the store reads, and the cache fill (`set`), that follow a missed `get` in the same call (also in a nested
  `call`); they are charged on the share of gets that miss. A function whose tests never missed is charged no miss cost, and no
  other function's is borrowed for it.
- **Edge caches** (CDN) on a request path pass requests through: their `hitRatio` setting is not credited, like every cache's (§5.4).
- **Outside services.** Latency is a fixed `EXTERNAL_CALL_MS` (100 ms) a call, whatever block the reader drew and its `latencyMs`
  setting; their load goes evenly to the sink parts the calling part can reach.
- **Managed ceilings.** `caps.managed` is a ceiling (the smaller of the two) for a block that has a capacity (a function's
  concurrency, a key-value store) and the capacity itself for a block that has none. An API gateway's `rateLimit` is its capacity
  (over it is overloaded), not dropped requests.
- **Queues and streams.** A queue's messages are shared evenly by the handler functions listening (no weighting by spare capacity);
  an event stream's partitions limit its consumers as in the simulator. A handler's rate is the rate of the publishes that feed it.
- **Failure.** A lost unit is the setting minus one (`replicas`, `instances`, `nodes`; `maxInstances` too when autoscale is on); a part
  with one unit is removed whole. Clients, schedulers, outside services, proxies and edge caches are never removed (they have no
  unit setting). `each_zone` uses the groups of kind `zone`; with none drawn, the whole design except clients, schedulers and outside
  services is one zone. **A part is in a zone by its parent group** (the group the part is placed in on the canvas), never by where it sits: two zones drawn
  on the same spot, or beside the parts, hold nothing. When no drawn zone holds any part, the zones protect nothing and the whole design is one zone too,
  and the message says so plainly (`no zone holds a copy of <server>: draw two zones and put a copy of each part in each`). A part with no zone is in no zone,
  so it survives a zone going down, and a zone that holds only parts off every request path is not run. A handler left with no part is a backlog, which failure tests never allow.
- **`allowBacklog`** lets a load test accept work behind a queue that lags: a part is not overloaded for that test when its synchronous
  load alone fits, and function latency is then worked out without the handlers' load on the parts they share.
- **The caps** clamp `instances`, `maxInstances` (only for autoscaled servers), `replicas`, `shards`, `nodes` and `partitions`, one
  hint (`clamped`) each. Validation also requires scale tests to ask for at most 100 x the peak (a stress search cannot see beyond
  it), at most 12 scale tests, and `caps.maxInstances >= caps.instances`.
- **Verdict order and what a failure ends.** Load and stress tests run before failure tests, visible before hidden in each kind; the
  first one that fails is the verdict and the tests after it are `skipped`. A hidden scale test shows its title, status and message
  (in bands), nothing else. The score is the first stress test's, and `atLeastMax` is true when it held 100 x.
- **Stress.** The search is geometric (traffic is multiplicative): the peak, 100 x, then halving the ratio until within 0.5 %, at most
  `STRESS_RUNS` (24) passes, the last always the test's own `minHeadroom`, so the verdict never depends on where the search stopped.
  Because of the 0.5 % tolerance a Run may show 4.98 where the exact figure is 5.
- **Review hints** are read from the visible scenarios' traces only, and only on results that reached the scale stage. A handler or
  schedule no visible test triggered reads "never ran in the tests, so its load is not counted" on Run and "never ran in the visible
  tests (if no hidden test runs it either, its load is not counted)" on Submit, because Submit's profile also holds the hidden ones.
  The simulator's own warnings (`HOT`, `SINGLE_POINT_OF_FAILURE`) come from one pass at the peak on the visible profiles. A split
  candidate is a service file serving two clients whose traffic shares are at least 5 x apart.
- **The trace** gained what the review and the scale model need: the profiled runs (`world.runs`), what the files declared
  (`world.declared()`), `ret` on a call, `fields` and `at` (file, line) on a `find`, and `behind` on the reads and fills after a missed `get`.

### 8.7 Where step 4 differs from the text above

What was built in step 4 (`backend/models/Submission.js`, `backend/services/{judgeQueue,runnerClient,submissionResult,accepted}.js`,
`backend/controllers/submissionController.js`, `backend/repositories/submissionRepo.js` (every database read and write of a row, since cleanup 3), `backend/judge/runner/{job,frame}.js`), where it is not word for word what §6.1, §9.2, §10 and §13 say:

- **The result is stored as text.** The row keeps the summary fields as columns (`verdict`, `passed`, `total`, `hiddenPassed`, `score`, `finishedAt`, `ms`) and the rest of
  the redacted result (`stage`, `message`, `results`, `hints`, `failed`, `errors`, `parts`, `described`, `scale`) as one JSON text, `result`, like the canvas: a visible test holds
  values the reader's code returned, whose keys MongoDB may refuse as field names. `GET .../:id` sends them flat beside the summary, built without parsing.
- **`score` is `{ maxRps, headroom, atLeastMax, bottleneck }`**, from the first stress test: step 3 added `atLeastMax` ("holds at least 100 x"), and `bottleneck` is the name of the
  first part to break (the full `firstToBreak` stays in `scale.score`). The whole of step 3's `scale: { estimate, bands, tests, score }` is stored, with `estimate: false` and
  `bands: true` forced.
- **Redaction is done twice.** `core/verdict.js` already collapses a hidden failure; `services/submissionResult.js` rebuilds the result from an allowlist before it is stored:
  a hidden test keeps its id, title and status only, a hidden failure has no message and no errors, a hidden scale test keeps its status and (banded) message, and the exact
  figures `busy` and `latencyMs` are dropped from the visible ones. A result with a verdict the judge does not know is refused and counts as a failed attempt. A log is cut at 64 KB,
  and a result over 512 KB loses its logs and failure details before it is stored.
- **The list rows also carry `status`**, and `verdict`, `passed`, `total`, `hiddenPassed` and `score` are `null` while a row is queued or running, so the page can show the one in flight.
- **`accepted` and `acceptedAt` exist only where the app has a judge** (`judgeStore` and the queue are given to `createApp`; the real server always does). Apps built without
  one, which older tests do, answer the two progress reads exactly as before. The first Accepted ticks `solved` with the time it finished.
- **The job the runner is sent** is `{ mode: "submit", canvas, files, judge, lookup }`: `judge` is the full file (the one place the hidden tests go), and `lookup` holds only the
  components the canvas uses, as `[id, spec]` pairs without `propsByKey` (a Map does not cross JSON; the runner rebuilds it). The runner has no components file and no database.
  `runJob` calls `judgeDesign` for this shape and keeps the step 1 shape for the runtime tests; the framing of the socket moved to `judge/runner/frame.js` so the API's client and
  the server cannot drift. `ms` is added by the runner, stored on the row and never returned.
- **What counts as a failed attempt** (the second ends as Judge Error): the runner cannot be reached or closes without a whole answer, answers `error`, answers for another attempt,
  sends an unreadable or unknown result, does not answer within the lease (the API cuts the socket, which frees the runner), or the lease expires and the watchdog finds it. A
  `busy` answer is not one. After a failure the instance is left alone for 2 s, after `busy` for 3 s. A problem that has lost its judge between Submit and hand-over ends as Judge
  Error at once (retrying cannot help).
- **The limits are counters in the API's memory**, the minute and the day window both, so a restart of the API resets them (the same choice as the write limiter, §6.1 "in the handler").
  `submission_pending` carries `Retry-After: 5`, `judge_busy` `10`. The waiting count counts `queued` rows only. A retry of a known `clientId` is `202` with the row's current
  `status` (`done` included), whichever state it is in.
- **Account deletion** deletes the rows (which is also what empties the queue of that reader's work) and calls the queue through `onAccountDeleted` in `services/accountDeletion.js`,
  which cuts off a run of that reader's already on a runner.
- **Reads need only a well-formed slug**, so a reader can still see the history of a problem whose judge or content has since gone; `POST` answers `404 Problem not found` for an
  unknown problem and for one with no judge, like `GET /problems/:slug/judge`.
- **Deploy wiring (issue #70):** `deploy-renovate.yml` now creates the group and user, adds the API's user (also `SupplementaryGroups=` in its drop-in), installs
  `judge-runner@.service` with its path rewritten to the app folder, and restarts the runners before the API (`ops/DEPLOY.md`, "Judge runner").

### 8.8 The two problems' judge files (step 5)

`content/judges/order-status-updates.json` and `content/judges/restaurant-search.json`, with their calibration (§8.4) in `backend/test/judgeCalibration.test.js`
and the designs in `backend/test/calibration/` (`orderStatus.js`, `restaurantSearch.js`, and for the third problem `urlShortener.js`, §8.8.1, and for the fourth `pasteBin.js`, §8.8.2, and for the fifth `rateLimiter.js`, §8.8.3, and for the sixth `newsFeed.js`, §8.8.4, and for the seventh `notificationSender.js`, §8.8.5, and for the eighth `imageServing.js`, §8.8.6, and for the ninth `leaderboard.js`, §8.8.7, and for the tenth `ticketBooking.js`, §8.8.8, and for the eleventh `chatMessageStore.js`, §8.8.9, and for the twelfth `indVsPakLiveScore.js`, §8.8.10; `restaurantSearch.js` is also §8.8.11 and `orderStatus.js` is also §8.8.12; the wrong designs are test code and never served, and the reference of each is read from `content/solutions/<slug>.json`, which readers are served once signed in). What was decided, because the problem pages
say what to build but not what to call:

- **Traffic is a teaching number, and the page says the same one (owner, 2026-12-18).** `order-status-updates` has `peakRps` 1,000 and `restaurant-search` 4,000, and each page states
  that peak, the latency targets and the 2 x headroom (`problemJudgeFigures.test.js` keeps them equal). The page once said 20 thousand: a server is
  rated 500 requests a second, so that figure would need more instances per part than the caps allow while teaching nothing more. The caps are
  chosen with the wrong designs (below) so that the reference fits with room and the mistakes that are wrong by size still fail at the caps.
- **order-status-updates** (customer app, courier app): `place_order` (idempotent on `idempotency_key`), `update_status` (one step forward only, a repeat is a no-op),
  `get_status` (cacheable) and `get_history`; the one outside service is `push`, one notification per change, so a handler that is delivered the same message twice
  must not send twice. Caps `shards 1, replicas 2`: one shard is enough, and a history `find` with no index (100 reads each) overloads even a database at its caps.
  The reference splits the customer's service from the courier's (the review would otherwise hint at it). Reads of the status are cheap at this traffic, so a design with
  no cache at all is also Accepted: the problem is about durability, ordering and notifying once, not about the cache. Its endpoints, rules, scenarios and designs are in §8.8.12.
- **restaurant-search** (customer app, restaurant app): `search(query, area)`, `list_restaurant` (replaces everything a restaurant had listed) and `set_open`. A
  restaurant delivers to one `area`; ranking is whole-dish match first, then the soonest delivery, then the name and the id (the page's "distance" is not modelled). The store is a
  search engine whose rows are one per thing a customer can type (a whole dish and each word of it), since `find` is equality only. The search cache's TTL is the page's
  "under a minute": the reference uses 30 s, and 5 minutes is a wrong design. Caps `nodes 3`: a design with no cache sends 3,900 reads a second to an engine that
  holds 3,000 at its cap. `list_restaurant` and `set_open` have loose latency targets (2 s and 1 s): they write one row per dish and word. Its endpoints, rules, scenarios and
  designs are in §8.8.11.
- **Calibration** keeps these true in CI: the reference is Accepted on Submit with no hint, every scale test passed, a stress score of at least `minHeadroom` and
  (exact figure, on Run) at least 1.5 x of it, every part within the caps; Run from the public file accepts it and runs no hidden test; the same submission twice
  gives the same result; the starting design (every file as its template) is a Compile Error; and each wrong design gets exactly its verdict and failed test, the ones
  marked `atCaps` also with every setting raised to the caps. Every hidden correctness test is failed by some wrong design, or is listed in the design file's
  `UNGUARDED` with the reason, so a new hidden test without one is a decision.
- **Not covered:** the browser build (Run in a Web Worker) is the same core and is exercised by the frontend step; here Run is the Node build.

#### 8.8.1 url-shortener (the third problem)

`content/problems/url-shortener.json`, `content/judges/url-shortener.json`, `backend/test/calibration/urlShortener.js`. **Easy**: the owner's statement for tech.katta.cc
(Zotato's promo SMS) is kept as it is, and the problem is two calls, one read-heavy and one write, with one idea each (a cache in front of a keyed table, and a replica);
it has no queue, no outside service and no search. The page's `_why` says which of the owner's figures changed. The figures and why:

- **Peak 4,000 requests a second, 99 % of them opens** (3,960 `open_link`, 40 `create_link`: the owner's 100 to 1). The owner's page said 2,500. The generic rush-hour test is 3 x the peak,
  and one SQL primary with the one replica `caps.replicas 1` allows reads 10,000 a second, so a design with **no cache** sends 11,880 reads a second and fails `rush-hour`. At 2,500 the same
  design would pass every test, and the problem would no longer teach the cache. `caps.replicas` stays 1 for the same reason (2 replicas read 15,000 and let it through), and 1 is
  all fault tolerance needs: with the replica gone the primary still reads 5,000, above the 3,960 opens that reach it when the cache is empty.
- **Latency 100 ms to open, 200 ms to create** (the owner's), **headroom 2 x**, the default. **Cache**: `hitRatio` 0.95, `workingSet` 1,000,000 (the owner's hot links) and `ttlFullSeconds` 3,600
  (the owner's hour of freshness), so the reference's cache (3,600 s, 1,000,000 items) earns the full ratio and a smaller or shorter-lived one earns less.
- **Scenarios.** Visible: `create-then-open`, `unknown-code-is-not-found` (404), `custom-alias`, `alias-taken-is-refused` (409), `link-expires` (410), `invalid-url-is-refused` (`invalid_url`, 400: not http or https with a host) and
  `expired-alias-can-be-taken-again` (an alias whose link has expired is free) and `open-while-the-cache-times-out` (the cache times out on the open; the link still opens, §5.3.1). Hidden: `codes-never-repeat` (40 creates, each must open to its own URL), `expired-link-is-gone-even-when-cached`, `alias-taken-keeps-the-first-link`,
  `open-after-the-cache-is-emptied` (the redirect after a miss), `alias-made-after-a-miss-opens` (a code looked up before it existed opens once it is made, whatever the design does about remembering a miss),
  `live-alias-stays-taken-until-it-expires`, `no-expiry-never-expires` (400 days later), `open-while-the-cache-is-down` (the cache fails for three calls: a read, the fill after it and the next read) and
  `create-retry-after-a-database-error` (the first create gets a database error and may answer any error or succeed, `orOk`; the retry with the same key succeeds and returns the first create's code when there was one, the link opens, and a second retry returns the same code). The statement lists every endpoint's fields, response and error codes. `create_link` is `idempotent` (a marketing tool retries);
  there is no topic, so the duplicate-delivery test is not derived. Click counts are left out: the owner's statement has no write per open, and one would put 3,960 writes a second on the store.
- **Calibration.** The reference (two zones, 18 redirect servers in each and 2 link servers in each, one SQL database with a replica, a two-node cache) is Accepted with no hint and holds 3 x on Submit (4.5 x on Run). Wrong designs and their
  verdicts: `aliases-in-a-python-set` (Runtime Error on `alias-taken-is-refused`: the other copy writes the same key), `alias-overwrites-the-first-link` (Wrong Answer), `codes-from-a-tiny-space` (Wrong Answer on
  `codes-never-repeat`), `expiry-ignored-on-a-cached-link` (Wrong Answer), `no-idempotency-check` (Wrong Answer, generic retry), `links-only-in-the-cache` (Wrong Answer), `no-cache`
  (Doesn't Scale on `rush-hour`, also at the caps), `one-database-no-replica` (Not Fault Tolerant on `one-down`), `one-small-redirect-server` (Doesn't Scale on `peak`) and `missing-redirect-wiring` (Wiring Error).
  Chaos wrong designs: `no-fallback-when-the-cache-is-down` (Runtime Error on `open-while-the-cache-times-out`, message `while link_cache timed out on cache.get, GET /links/<code> answered 500 (expected 200)`),
  `cache-fill-failure-not-caught` (Wrong Answer on `open-while-the-cache-is-down`: the read is survived, the fill after it is not) and `claim-before-write` (Wrong Answer on `create-retry-after-a-database-error`: a create marks its key before the link is written, so its retry is refused) and `retry-under-another-key` (the same test: the create succeeds under another key, so the client's retry makes a second link).
  The reference, and every correct design below, catches `Unavailable` and `Timeout` from the cache and reads the database instead. `no-idempotency-check` is now stopped by `create-retry-after-a-database-error` (it runs before the generic retry test),
  and `links-only-in-the-cache` by the visible cache-timeout test (a Runtime Error: it has no database to fall back on), so `open-after-the-cache-is-emptied` is listed in `UNGUARDED` with that reason.
  Later wrong designs: `invalid-url-accepted`, `invalid-url-stored-then-refused`, `expired-alias-refused`, `reused-alias-opens-the-old-link`, `not-found-remembered-for-good`, `alias-of-an-expiring-link-is-free` and `default-expiry-of-30-days`.
  **Correct designs** (`CORRECT` in the design file, run by `judgeCorrectDesigns.test.js`): the reference, one that asks the database for the idempotency key twice before giving up (`retries-the-database-inside`), counter codes in base 62 (a counter row moved with `update_if`), and one server for both endpoints written as folders with a write-through cache that also
  remembers a miss (it carries the `split_candidate` hint, which is advice). The judge never forces one answer.
  The generic `restart`, `cacheFlush` and `retry` tests have no wrong design of their own (the first is caught earlier by two copies, the others by the problem's own hidden tests), and say so in `UNGUARDED_GENERIC`.
- **`_why`.** JSON has no comments, so a judge file may carry a top-level `_why` object (one reason per figure or scenario id). It is validated as text, never served (`publicJudge` copies fields by name),
  and a problem file's `_why` is dropped by the problem store before it is served.

#### 8.8.2 paste-bin (the fourth problem)

`content/problems/paste-bin.json`, `content/judges/paste-bin.json`, `backend/test/calibration/pasteBin.js`. **Easy**: the owner's statement for tech.katta.cc (Zotato engineers sharing logs) is kept, and it is
the URL shortener's shape with a different lesson: **the size of an item** (10 KB) decides how much a cache can hold. The page's `_why` lists every figure that changed from the owner's file. The figures and why:

- **Peak 4,500 requests a second, 99 % of them opens** (4,455 `get_paste`, 45 `create_paste`). The owner's peak is kept. His 30 saves a second became 45 because the judge splits the peak by a share and 1 % is the nearest round one.
  The generic rush-hour test is 3 x the peak, 13,365 opens a second, and one SQL primary with the one replica `caps.replicas 1` allows reads 10,000, so a design with **no cache** (or a cache that holds
  too little) fails `rush-hour`. With the replica gone the primary still reads 5,000, above the 4,455 opens that reach it when the cache is empty, so one replica is enough for fault tolerance.
- **Latency 80 ms to open, 200 ms to create**, **headroom 2 x**. The owner has 100 ms (quiet hour) and 80 ms (incident); the judge has one target per function, graded at the peak and at the 3 x rush, so the stricter is used,
  and it needs 20 open servers in each zone (at 16 + 16 the servers are 83 % busy at the rush and an open takes longer than 80 ms). The 200 ms for a save is not the owner's (he gives none).
- **Item size.** The judge cannot weigh bytes, so the cache's `max_items` carries it: `hitRatio` 0.95, `workingSet` 1,000,000 (the owner's hot set, 10 GB at 10 KB each) and `ttlFullSeconds` 3,600 (the owner's reference hour).
  The reference's cache (1,000,000 items, 3,600 s) earns the full ratio; a cache of 200,000 items (a fifth, the owner's small cache) earns a fifth of it, and one that expires in 30 s almost none.
- **Not modelled, so not graded:** the owner's budget (no price per part, §12), his 99.9 % and 95 % availability (the one-down, zone-down and chaos tests stand for them) and the sync of a replica
  (his "async replica: Data Lost" has no counterpart). `create_paste` is not `idempotent`: the owner has no retry promise, so no retry test is derived.
- **Endpoints and rules.** Both functions have `http`, so the problem has the LLD screen: `POST /pastes` (`create_paste`; `empty_body` 400, `too_large` 413) and `GET /pastes/{id}` (`get_paste`; `not_found` 404). The statement has an Endpoints
  section with every field, response and error. A paste is at most 10,000 characters (the owner's 10 KB, counted in characters) and not empty; exactly 10,000 is kept, only the empty string is empty (a text of spaces is a paste), and the text comes back exactly as written.
  The judge never forces one answer: random or counted ids, one server or two, cache-aside or write-through. Each new choice has a `_why` entry in the judge file.
- **Scenarios.** Visible: `create-then-open`, `unknown-id-is-not-found`, `two-pastes-stay-apart`, `an-opened-paste-opens-again` (open twice, then two hours later, past the cache's hour), `empty-paste-is-refused`, `too-large-paste-is-refused` (10,001 characters) and
  `open-while-the-cache-times-out` (§5.3.1). Hidden: `ids-never-repeat` (40 creates, each must open to its own text), `a-long-paste-comes-back-whole` (10,000 characters, the limit itself), `a-paste-comes-back-exactly` (tabs, trailing spaces, blank lines, non-English letters),
  `a-paste-of-only-spaces-is-kept`, `open-after-the-cache-is-emptied`, `ids-stay-unique-after-the-cache-is-emptied`, `open-while-the-cache-is-down` (the cache fails for three calls: a read, the fill after it and the next read) and
  `create-while-the-cache-is-down` (for a design that writes the cache in a create). **No retry-after-a-database-error test:** `create_paste` is not `idempotent` (no key to find the first create again), so a retry cannot be told from a new paste.
- **Calibration.** The reference (two zones, 20 open servers in each and 2 create servers in each, one SQL database with a replica, a two-node cache of 1,000,000 items) is Accepted with no hint and holds 3 x on Submit (4.47 x on Run).
  Wrong designs and their verdicts: `small-cache` (Doesn't Scale on `rush-hour`, also at the caps), `no-cache` (the same), `cache-expires-in-seconds` (the same), `one-database-no-replica` (Not Fault Tolerant on `one-down`),
  `one-small-open-server` (Doesn't Scale on `peak`), `ids-from-a-tiny-space` (Wrong Answer on `ids-never-repeat`), `ids-counted-in-a-python-variable` (Runtime Error on `two-pastes-stay-apart`: both copies hand out the same id),
  `id-counter-kept-in-the-cache` (Wrong Answer on `ids-stay-unique-after-the-cache-is-emptied`), `pastes-only-in-the-cache` (Runtime Error on `open-while-the-cache-times-out`: no table to fall back on), `long-paste-cut-short` and `limit-one-too-low` (Wrong Answer on `a-long-paste-comes-back-whole`),
  `size-limit-not-enforced` and `too-large-answered-with-400` (Wrong Answer on `too-large-paste-is-refused`; the second says the status it expected), `empty-paste-accepted` (`empty-paste-is-refused`), `trailing-spaces-trimmed` (`a-paste-comes-back-exactly`),
  `spaces-only-paste-refused` (`a-paste-of-only-spaces-is-kept`), `no-fallback-when-the-cache-is-down` (Runtime Error on `open-while-the-cache-times-out`), `cache-fill-failure-not-caught` (Wrong Answer on `open-while-the-cache-is-down`),
  `cache-write-not-caught` (Wrong Answer on `create-while-the-cache-is-down`) and `missing-open-wiring` (Wiring Error).
  **Correct designs** (`CORRECT`, run by `judgeCorrectDesigns.test.js`): the reference, counter ids in base 62 (a counter row moved with `update_if`), short random ids checked against the table, and one server for both endpoints written as folders with a helper file and a write-through cache (it carries the `split_candidate` hint, which is advice).
  `open-after-the-cache-is-emptied` is listed in `UNGUARDED`: its one wrong design is stopped earlier by the visible cache-timeout test. The generic `restart` and `cacheFlush` tests have no wrong design of their own and say so in `UNGUARDED_GENERIC`, for the same reasons as the URL shortener's.

#### 8.8.3 rate-limiter (the fifth problem)

`content/problems/rate-limiter.json`, `content/judges/rate-limiter.json`, `backend/test/calibration/rateLimiter.js`. **Easy**: the owner's statement for tech.katta.cc (Uber Eats' public API, 100 calls a minute per user)
is kept (the story is Uber Eats; the owner's source says Zotato), and it is the first problem with **no cache to size**: every check is a write, so the lesson is a **partitioned store** and how many nodes the peak needs. The owner's "a route must end at a database, not at
a cache" is graded by a test the judge already derives, not by a change to the judge core. The page's `_why` lists every figure that changed from the owner's file. The figures and why:

- **Peak 12,000 requests a second, 99.5 % of them checks** (11,940 `check`, 60 `get_usage`). The owner's peak is kept; his 20 to 50 dashboard reads a second became 60 because the judge splits the peak by a share and 0.5 % is the nearest round one.
  A check is one read and one write of the user's row (`get`, then `insert` or `update`), so the store sees 11,940 of each. One SQL shard takes 1,000 writes a second (the owner's 10,000 is the old lab's figure), so with `caps.shards 4` a SQL design
  is 4,000 and fails `peak` at any size.
- **Latency 100 ms to check** (the owner's p99), **200 ms for the dashboard's read** (not the owner's: he gives none), **headroom 2 x**. A check is about 40 ms with no queueing; 100 ms fails a design whose servers are 85 % busy at the peak.
- **The rush is 2 x, not the generic 3 x** (`generic.scale.rush`): 3 x the peak is 35,820 checks a second, which at 500 a server needs more servers than two zones of the 60-instance cap give, at a latency under 100 ms, whatever the design.
  2 x is the page's own headroom, so the rush-hour test asks for the latency the page promises at 2 x. The reference (40 checking servers in each zone, 6 storage nodes) is about 60 % busy there.
- **Endpoints and rules** (2026-12-20). Both functions have `http`, so the problem has the LLD screen: `POST /users/{user_id}/check` (`check`, the gateway's call for every request) and `GET /users/{user_id}/usage` (`get_usage`). **Neither lists an error code.** A refused call is a normal answer (status 200, `allowed: false`, the count with it), not a 429 or an error code: the gateway needs the count with a refusal as with an allowed call and turns it into its own 429. The answer has no `remaining` (it is 100 minus `calls`) and no retry-after (it depends on where a design cuts the minute). The statement has an Endpoints section with every field and response.
  **The judge forces no answer.** Whole clock minutes (a minute number in the row or the key) and the last 60 seconds counted back from each call (a list of call times) are both correct: every test makes its calls at one moment or advances more than a minute (61 s, 2 m), so a clock edge and a sliding window agree. A token bucket is not allowed by the page's text: a refused call counts and the answer says how many calls were made, which a bucket's number is not. The counter itself cannot be in a cache (every check is a write, the SDK's cache has no increment, and a cache that is emptied loses it); the one cache a design may use is in front of the dashboard's read, which the page lets be a minute old, for at most 60 seconds. `check` is not `idempotent`, so there is no retry-after-a-database-error test.
- **Not modelled, so not graded:** how many copies a write waits for (`rf`, `w`), so the owner's "write to all copies: Unavailable" wrong design has no counterpart; the budget (no price per part, §12), so his "huge cluster: Over Budget" has none either; and his 99.9 % and 99 % availability
  (the one-down, zone-down and chaos tests stand for them). `check` is not `idempotent`: every call counts, so a retried check is a second call by design.
- **Cache-only counters are caught by the visible cache test.** The caps leave a cache usable, since the SDK lets one hold a counter with a time to live, but a design whose counts live only in a cache has no database to read from when the cache times out: `usage-while-the-cache-times-out` is a Runtime Error for it. That is the rule "the route ends at a database" made testable without a new kind of test. The derived `generic-flush-first-call-is-counted` no longer has a wrong design of its own (any design that survives the timeout keeps its count in the database, so emptying the cache loses nothing) and is in `UNGUARDED_GENERIC`.
- **Scenarios.** Visible: `first-call-is-counted`, `the-101st-call-is-refused` (the 100th is allowed, a refused call still counts), `users-are-counted-apart`, `the-count-starts-again-next-minute` (advances 2 minutes, so the next call is in another minute whatever second the run started at) and `no-calls-no-usage`.
  Added with the endpoints: visible `usage-while-the-cache-times-out` (the dashboard's read must be answered from the database when its cache times out; a design with no cache passes it).
  Hidden: `forty-users-stay-apart` (a shared counter), `a-blocked-user-is-let-in-next-minute` (120 calls, then the next minute), `usage-is-zero-after-the-minute-passes` (the dashboard must not show last minute's count), `reading-usage-is-not-a-call` (two reads, then a check that must say 3), `usage-while-the-cache-is-down` (the cache fails three calls: the read, the keeping of what was read and the next read) and `the-dashboard-is-at-most-a-minute-old` (61 s later the new minute's calls are shown, not a cached count).
- **Calibration.** The reference (two zones, 40 checking servers and 2 usage servers in each, one wide-column cluster of 6 nodes, no cache) is Accepted with no hint and holds 3 x on Submit (3.34 x on Run). Wrong designs and their verdicts: `sql-counters` (Doesn't Scale on `peak`, also at the caps),
  `counters-only-in-a-cache` (Runtime Error on `usage-while-the-cache-times-out`), `counts-kept-in-a-python-variable` (Wrong Answer on `first-call-is-counted`: the other copy has its own dict), `too-few-servers` and `tight-servers` (Doesn't Scale on `peak`, the second by latency),
  `too-few-storage-nodes` (Doesn't Scale on `rush-hour`), `one-usage-server` (Not Fault Tolerant on `one-down`), `all-servers-in-one-zone` (Not Fault Tolerant on `zone-down`), `limit-is-99`, `refusal-is-a-429` (an HTTP error instead of the normal answer) and `refused-calls-are-not-counted` (each Wrong Answer on `the-101st-call-is-refused`), `counts-never-restart` (Wrong Answer on `the-count-starts-again-next-minute`),
  `users-share-sixteen-counters`, `blocked-user-stays-blocked` and `usage-ignores-the-minute` (Wrong Answer on each hidden test), `missing-usage-wiring` (Wiring Error) and, made from the cached-dashboard design, `usage-cache-read-not-caught` (Runtime Error on `usage-while-the-cache-times-out`), `usage-cache-fill-not-caught` and `only-timeouts-are-caught` (`usage-while-the-cache-is-down`), `usage-counts-as-a-call` (`reading-usage-is-not-a-call`) and `dashboard-cache-lives-two-minutes` (`the-dashboard-is-at-most-a-minute-old`; its cache keeps a count 90 s).
  **Correct designs** (`CORRECT`, run by `judgeCorrectDesigns.test.js`): the reference; a row that keeps the time of each call of the last 60 seconds (no clock edge); one kind of server for both endpoints written as folders with a helper file and a row for each user and minute (it carries the `split_candidate` hint, which is advice); and the reference with a 60-second cache in front of the dashboard's read.
  The generic `restart` and `cacheFlush` tests have no wrong design of their own and say so in `UNGUARDED_GENERIC`: only a design whose state lives in the service itself loses a count at a restart, and two copies already fail it on the very first scenario; a design that keeps counts only in a cache fails the visible cache test first.

#### 8.8.4 news-feed (the sixth problem)

`content/problems/news-feed.json`, `content/judges/news-feed.json`, `backend/test/calibration/newsFeed.js`. **Medium**: the owner's statement for tech.katta.cc (Zotato's community app, a feed of the newest 20 posts) is kept, and
it is the first problem where **freshness fights the hit ratio**: a cache that forgets a feed after the 30 seconds the page allows is useless with 50 lakh feeds, and a long one is only safe if every post clears the feed it changes.
Fan-out stays out on purpose (a post is one write to one user's feed), as in the owner's text. Nothing in the judge core changed: the SDK's `cache.delete` is the invalidation (the trace counts it as a cache write) and the
hit-ratio model already turns a short lifetime into a low hit ratio. The page's `_why` lists every figure that changed from the owner's file. The figures and why:

- **Peak 8,800 requests a second, 10 opens to 1 post** (8,000 `get_feed`, 800 `publish_post`: the owner's figures whole, as shares 0.909091 and 0.090909).
- **Latency 120 ms to open** (the owner's 99th percentile), **200 ms to post** (not his: he gives none), **headroom 2 x**. The owner's median of 14 ms is **not graded**: the judge has one target per function and a server alone is 20 ms in the model.
  120 ms is met at the 3 x rush by servers up to about 80 % busy and missed beyond (`tight-servers`, 27 + 27 feed servers, is 89 %).
- **Cache**: `hitRatio` 0.99 (the share a post has just cleared is tiny), `workingSet` 5,000,000 (the owner's feeds, 20 GB at 4 KB) and `ttlFullSeconds` 3,600 (his reference hour). The cache's `max_items` carries the size: the reference's 4,000,000 feeds are his 16 GB,
  four fifths of the working set, so about 79 % of opens hit (his 80 %); 400,000 earns a tenth of that, and a cache that lives 30 seconds earns almost nothing. That is how "hardly any feed is asked for twice in 30 seconds" becomes a number.
- **Store**: a **document store** of two shards and one replica (caps `shards 2`, `replicas 1`), not the owner's NoSQL cluster of `rf 3, w 2`. The cache has to matter, and a wide-column cluster reads 10,000 a second a node, so three nodes would answer even the uncached rush.
  With two shards the rush's 26,400 reads a second are over 100 % (the same with a replica that serves reads), and a SQL design is stopped by its writes (1,000 a shard against 2,400 posts a second at the rush), which is the owner's `sql-feeds` wrong design.
- **Not modelled, so not graded:** how many copies a write waits for (`rf`, `w`), so the owner's `quick-writes: Data Lost` wrong design has no counterpart; the median of 14 ms; the budget of 1.75 lakh (no price per part, §12) and with it `big-everything: Over Budget`; and his availability figures
  (the one-down, zone-down and chaos tests stand for them). `publish_post` is not `idempotent`: a retried post is a second post by design. The post id (`new_id()`) is only a label inside a feed, so no scenario can tell two equal ids apart and none is graded.
- **Scenarios.** Visible: `a-post-shows-in-the-feed`, `a-new-feed-is-empty`, `newest-post-comes-first`, `feeds-are-kept-apart`, `the-feed-keeps-the-newest-20` (22 posts) and `a-feed-is-at-most-30-seconds-old` (read, post, advance 31 s, read: the promise).
  Hidden: `forty-feeds-stay-apart`, `the-first-post-shows-after-an-empty-feed-was-read` (the empty feed is cached too), `a-post-survives-the-cache-being-emptied` and `a-busy-feed-keeps-its-newest-20-over-hours` (25 posts, two hours, one more post: a write that starts from the cached feed loses the older ones).
- **Calibration.** The reference (two zones, 40 feed servers and 4 post servers in each, one document store of 2 shards and 1 replica, a three-node cache of 4,000,000 feeds that lives an hour and is cleared by every post) is Accepted with no hint and holds 3 x on Submit (3.89 x on Run).
  Wrong designs and their verdicts: `no-cache`, `small-cache`, `short-ttl-no-invalidate` and `sql-feeds` (Doesn't Scale on `rush-hour`, each also at the caps), `long-ttl-no-invalidate` and `clears-the-wrong-key` (Wrong Answer on `a-feed-is-at-most-30-seconds-old`),
  `feeds-only-in-the-cache` (Wrong Answer on `a-post-survives-the-cache-being-emptied`), `feeds-kept-in-a-python-variable` (Wrong Answer on `a-post-shows-in-the-feed`: the other copy has its own dict), `oldest-post-first`, `feed-grows-forever`, `users-share-sixteen-feeds`,
  `first-post-does-not-clear-the-cache` and `post-starts-from-the-cache` (Wrong Answer, one hidden test each), `too-few-servers` and `tight-servers` (Doesn't Scale on `rush-hour`, the second by latency), `one-database-no-replica` (Not Fault Tolerant on `one-down`),
  `all-servers-in-one-zone` (Not Fault Tolerant on `zone-down`) and `missing-cache-wiring` (Wiring Error). The generic `restart` and `cacheFlush` tests have no wrong design of their own, for the same reasons as the URL shortener's and the paste bin's, and say so in `UNGUARDED_GENERIC`.

#### 8.8.5 notification-sender (the seventh problem)

`content/problems/notification-sender.json`, `content/judges/notification-sender.json`, `backend/test/calibration/notificationSender.js`. **Medium**: the owner's statement for tech.katta.cc (Zotato's push notifications, 12,000 sends a second for a minute and then 1,000) is kept, and
it is the first problem **about a queue**: the servers hand a send over, workers deliver it later, and the lesson is how fast the workers must be to empty the backlog of a spike. Nothing in the judge core changed: the SDK's queue and at-least-once topic carry the fan-out and the duplicates,
`idempotent` carries the retried send, the `push` mock's `timeout` and `fail` behaviours carry the failing push, and the existing `load` test with `allowBacklog` and the `chaos` test with a spike carry the spike and the drain.
The page's `_why` lists every figure that changed from the owner's file. The figures and why:

- **Peak 1,000 requests a second** (999 `send_notification`, 1 `get_notification`), the owner's normal load, and the spike of 12,000 a second is its own test, not the peak. The stress and failure tests allow no backlog, so a peak of 12,000 would have asked for workers that deliver at spike speed
  (and taught nothing about a queue); the page's `Peak traffic` row says 1,000 and its `Spike` row 12,000.
- **The spike**: `the-spike` is a load test at 12 x with `allowBacklog`: the servers, the load balancer and the status read must carry 11,988 sends a second and answer within their latency, while the workers and the store behind them may be over 100 % busy (that is the backlog). `match-starts` is
  the chaos test for the deadline. A chaos run is 60 simulated seconds, so the spike is 5 seconds at 12 x from second 10 and the queue must be empty 22 seconds after it ends: the owner's minute of spike and 3 minutes to deliver are the same 1 to 3, and (12,000 - C) x 5 <= 22 x (C - 1,000) holds from C = 3,040 deliveries a second, the owner's 3,000 within 1.3 %.
  The judge needs an event to say when the trouble ends, so the store is 1.1 x slower while the spike lasts; errors may never pass 1 % (`recoverWithinS` 0), so the servers must accept the whole spike. A second, hidden chaos test (`a-part-dies-in-the-spike`) kills one unit of each part on the path in turn from second 10 to 25.
- **Latency 200 ms to send, 100 ms to check** (not the owner's: he gives none). A send is about 27 ms with no queueing and about 56 ms in the spike; 13 servers in each zone (92 % busy) miss it.
- **Caps** `instances 60, shards 2, replicas 1, nodes 1, partitions 1`, managed key-value store 5,000: two document shards take 6,000 writes a second, more than the workers write (about 3,700 at their limit) and half the spike, so a design that records every send in the send itself (the owner's no-queue design) fails `the-spike` at any size the caps allow;
  a SQL store (1,000 a shard) cannot keep up with the workers. One node or partition makes a wide-column or key-value store a single point of failure, since their writes (20,000 a node, 10,000 a partition) would let a design with no queue through.
- **Added to the owner's SEND, and why.** `get_notification` (the owner says a worker "records it in the database" but a test has no way to see that, and the restart and cache-flush tests need a read) and the `idempotency_key` of a send (the owner's "never lost" makes the queue deliver at least once and a caller may send twice, which is
  the same message twice). `send_notification` is `idempotent` and the topic is `atLeastOnce`, so the judge derives the retry and duplicate-delivery tests. The id is made from the key, so the server, which writes nothing, needs no store to recognise a retry; the worker looks the id up before it pushes.
- **Not modelled, so not graded:** the budget (no price per part, §12) and with it the owner's `many-workers: Over Budget`; how many copies a write waits for, so his `async-replica: Data Lost`; his 99.9 % availability (the one-down, zone-down and chaos tests stand for it). The generic rush-hour and slow-store tests are left out of the `scale` list: the spike is the rush, and the slow store is inside `match-starts`.
- **Scenarios.** Visible: `a-send-is-delivered-and-recorded`, `every-user-is-notified-once` (eight users) and `a-push-that-times-out-is-tried-again` (two timeouts, then a push). Hidden: `the-same-offer-goes-to-every-user` (forty users, one text), `a-refused-push-is-tried-again` (the push answers `{ok: false}`) and
  `a-push-that-never-works-ends-as-failed` (fifty timeouts: the notification ends as failed, not tried for ever).
  Added with the endpoints: visible `a-send-with-no-idempotency-key-is-refused` (`invalid_notification`) and `an-unknown-notification-reads-queued`; hidden `a-send-with-no-text-is-refused`, `a-send-with-no-user-is-refused`, `a-refused-send-changes-nothing` (two refused sends, then a valid send with the key the first one used: one push in all, and the key was not used up) and `send-retry-after-a-database-error` (`orOk`, below).
- **Calibration.** The reference (two zones, 20 servers and 22 workers in each, one queue, one document store of 2 shards and 1 replica) is Accepted with no hint and holds 3 x on Submit (3.67 x on Run). 18 workers in each zone miss `match-starts` and 19 pass. Wrong designs and their verdicts: `no-queue` (Doesn't Scale on `the-spike`, also at the caps),
  `too-few-servers` and `tight-servers` (Doesn't Scale on `the-spike`, the second by latency), `workers-for-the-average` and `one-shard-store` (Not Fault Tolerant on `match-starts`), `sql-store` (Doesn't Scale on `headroom`, also at the caps), `one-database-no-replica` (Not Fault Tolerant on `one-down`),
  `all-servers-in-one-zone` (Not Fault Tolerant on `zone-down`), `no-dedupe-at-the-worker` and `sent-only-in-a-python-variable` (Wrong Answer; the derived retry test until the endpoints, then `send-retry-after-a-database-error`), `dedupe-only-at-the-front-door` (Wrong Answer on the derived duplicate-delivery test), `status-only-in-a-cache` (Wrong Answer on the derived cache-flush test),
  `a-timeout-loses-the-notification`, `retries-for-ever`, `a-refusal-counts-as-sent` and `one-notification-per-offer-text` (Wrong Answer, one test each), `a-timeout-crashes-the-worker` (Runtime Error) and `missing-queue-wiring` and `missing-retry-wiring` (Wiring Error; the retry is a worker publishing to the queue it reads, which needs its own arrow).
  The generic `restart` test has no wrong design of its own and says so in `UNGUARDED_GENERIC`, for the same reason as the URL shortener's. `a-part-dies-in-the-spike` and `zone-down` are passed by the reference and not the only test any wrong design fails (a design too weak for them fails `match-starts` first).
- **Endpoints and rules** (2026-12-20). Both functions have `http`, so the problem has the LLD screen: `POST /notifications` (`send_notification`; **202**, because the send is accepted and delivered later, which the judge does not check: it checks only error statuses; the one error is `invalid_notification` 400, a send with no user, no text or no idempotency key) and `GET /notifications/{notification_id}` (`get_notification`; no error). The key is refused when empty because
  every empty key would make the same notification id, so the second caller's push would silently never go out. There is no `not_found`: the server writes nothing on a send (the spike is more than the store takes), so it cannot tell an id nobody sent from one still in the queue, and the page says both read `queued`. The statement has an Endpoints section with every field, response and error, and Uber Eats replaces Zotato (the traffic figures are unchanged).
  A refused send changes nothing: it is not published, so no worker pushes for it, and its key stays free. The judge never forces one answer: the send may look the notification up first and answer a repeat with the recorded status (the page says `queued`, or the recorded status), the worker may put a failed push back in the queue or try again in its own loop (no arrow from the worker to the queue then), routes or plain functions, one file or folders. No test looks at what a send answers beyond its id, so the owner's no-queue design (which answers `sent` because it pushed) is still stopped by `the-spike` and not by a correctness test.
  The problem has no cache, so it has no cache-fault tests. `send_notification` is `idempotent`, so `send-retry-after-a-database-error` is written by hand as well: a send is delivered, a store call then fails (put after the delivery, so no worker is hit), the retried send may answer any error or succeed, the status checks after it may too (the fault waits for the next store call, which is a status check when the design's send never touches the store), and then the id is the same, the status is `sent` and the user has one push in all. The retried sends are delivered at the end, so a worker with no check for a notification it has recorded pushes twice and fails here, before the derived retry test.
- **Correct designs** (`CORRECT`, run by `judgeCorrectDesigns.test.js`): the reference; one whose send looks the notification up first and answers a repeat of a recorded send with its status (it makes the store take the reads too, and holds the spike); and one written as folders (routes with a helper file for the servers, a handler with a policy file for the workers) whose worker tries the push again in its own loop of 5 instead of putting the message back in the queue, with no arrow from the workers to the queue.
- **Wrong designs added with the endpoints:** `empty-key-accepted`, `empty-text-accepted` and `empty-user-accepted` (Wrong Answer on the refusal test of each), `invalid-notification-answered-with-422` (Wrong Answer on the visible refusal; the message says the status it expected), `refused-send-is-published-anyway` (`a-refused-send-changes-nothing`: publishes first, checks after) and `unknown-id-is-not-found` (`an-unknown-notification-reads-queued`). The hand-written designs (`no-queue`, the cache ones, the front-door one) carry the refusal too, so each still fails the test it was made for. `no-dedupe-at-the-worker` and `sent-only-in-a-python-variable` now fail `send-retry-after-a-database-error` (Wrong Answer), which comes before the derived retry test, so `retry` is in `UNGUARDED_GENERIC` with that reason; `UNGUARDED` is empty.

#### 8.8.6 image-serving (the eighth problem)

`content/problems/image-serving.json`, `content/judges/image-serving.json`, `backend/test/calibration/imageServing.js`. **Medium**: the owner's statement for tech.katta.cc (Uber Eats restaurant photos, 200 KB each, never changed after upload) is kept, and it is the first problem
about **object storage** and the first with a **CDN** on the canvas. Nothing in the judge core changed: the SDK's object storage (a `put`/`get` schema file, like the key-value store), the cache with its `max_items` and `caps.managed` (a ceiling for a block with no capacity of its own, §8.3.1)
are enough. What the judge cannot grade is the owner's lesson that the bytes never pass through the API servers: its CDN passes requests through without credit (§5.5), the judge cannot weigh bytes and a test cannot send to a signed link,
so **the upload call carries the photo as text** and the page says so. The page's `_why` lists every figure that changed from the owner's file. The figures and why:

- **Peak 5,000 requests a second, 49 views to 1 upload** (4,900 `get_image`, 100 `upload_image`; the owner's 60,000 and 1,250 are 48 to 1). A server is rated 500 a second and the caps allow 60 instances, so the owner's peak would need more servers than any design here may have, and the owner's design has no server on the view path, which this judge cannot express.
- **Latency 160 ms to view, 110 ms to upload**: the owner's 99th percentiles. His median of 10 ms is not graded (one target per function; a server alone is 20 ms). 24 + 24 view servers are 61 % busy at the 3 x rush and hold; 17 + 17 (86 %) miss 160 ms (`tight-servers`). **Headroom 2 x**.
- **Cache**: `hitRatio` 0.95 (the owner's CDN hit ratio), `workingSet` 1,000,000 (the hot tenth of his 10,000,000 photos, 200 GB at 200 KB) and `ttlFullSeconds` 3,600. The cache's `max_items` carries the size: the reference's 1,000,000 earns the full ratio, 20,000 earns a fiftieth of it, and a cache that lives 30 seconds earns almost nothing.
- **Object storage ceiling** `caps.managed["object-storage"]` 10,000 calls a second, a teaching number (his store serves a million and cannot be overloaded). It is why the cache matters: views and uploads share the store, so a design whose views all miss makes the store about half busy at the peak and an upload (a write to it) takes about 120 ms against its 110, so it
  fails `peak` (at the 3 x rush it would send 14,700 reads a second to a store that answers 10,000). The reference sends 245 reads a second at the peak. Caps `instances 60, nodes 3`; `replicas`, `shards` and `partitions` are as the paste bin's and the reference uses none.
- **Not modelled, so not graded:** that photo bytes bypass the servers; the median of 10 ms; the budget (the owner's statement says Rs 60,000 and his constraints and test say Rs 30,000; the page uses 30,000; no price per part, §12) and with it his `many-servers: Over Budget`; that a photo is kept in object storage and not a database (the judge cannot weigh bytes, so a design that
  keeps photos in a key-value store with a cache passes). `upload_image` is not `idempotent`: a retried upload is a second photo with its own name, which breaks no promise, so no retry-after-a-database-error test is derived.
- **Endpoints and rules.** Both functions have `http`, so the problem has the LLD screen: `POST /restaurants/{restaurant_id}/images` (`upload_image`; `empty_photo` 400, `too_large` 413) and `GET /images/{image_id}` (`get_image`; `not_found` 404). The statement has an Endpoints
  section with every field, response and error. A photo is a text of at most 10,000 characters (it stands for the 200 KB; the judge sees text, not bytes) and not empty; exactly 10,000 is kept, and the photo comes back exactly as uploaded. No unknown-restaurant error: the statement has no list of restaurants to look one up in.
  The judge never forces one answer: random or counted names, one server or two, a CDN or none, cache-aside or write-through, object storage or a SQL database for the photo. Each choice has a `_why` entry in the judge file.
- **Scenarios.** Visible: `upload-then-view`, `unknown-photo-is-not-found`, `two-photos-stay-apart`, `a-new-photo-gets-a-new-name` (two uploads for one restaurant: the old name still shows the old photo) and `a-viewed-photo-views-again` (view twice, then two hours later, past the cache's hour).
  Also visible: `empty-photo-is-refused`, `too-large-photo-is-refused` (10,001 characters) and `view-while-the-cache-times-out` (§5.3.1).
  Hidden: `names-never-repeat` (forty uploads, each viewed by its own name), `a-large-photo-comes-back-whole` (10,000 characters, the limit itself, standing for 200 KB), `a-photo-comes-back-exactly` (spaces, a tab, blank lines, non-English letters), `a-photo-views-after-the-cache-is-emptied`,
  `names-stay-unique-after-the-cache-is-emptied`, `view-while-the-cache-is-down` (the cache fails for three calls: a read, the fill after it and the next read) and `upload-while-the-cache-is-down` (for a design that writes the cache in an upload).
- **Calibration.** The reference (a CDN and a load balancer in front, two zones with 24 view servers and 2 upload servers in each, one object storage, a two-node cache of 1,000,000 photos that lives an hour) is Accepted with no hint and holds 3 x on Submit (4.89 x on Run). Wrong designs and their verdicts:
  `no-cache`, `small-cache` (20,000 photos) and `cache-expires-in-seconds` (Doesn't Scale on `peak`, each also at the caps: the uploads are slowed by the store the views keep calling), `tight-servers` (Doesn't Scale on `rush-hour`, by latency), `one-small-view-server` (Doesn't Scale on `peak`),
  `all-servers-in-one-zone` (Not Fault Tolerant on `zone-down`), `names-from-a-tiny-space` (Wrong Answer on `names-never-repeat`), `name-made-from-the-restaurant` (Wrong Answer on `a-new-photo-gets-a-new-name`), 
  `large-photo-cut-short` and `limit-one-too-low` (Wrong Answer on `a-large-photo-comes-back-whole`), `names-counted-in-a-python-variable` (Wrong Answer on `two-photos-stay-apart`: both copies hand out the same name), `name-counter-kept-in-the-cache` (Wrong Answer on `names-stay-unique-after-the-cache-is-emptied`),
  `size-limit-not-enforced` and `too-large-answered-with-400` (Wrong Answer on `too-large-photo-is-refused`; the second says the status it expected), `empty-photo-accepted` (`empty-photo-is-refused`), `photo-trimmed` (`a-photo-comes-back-exactly`),
  `no-fallback-when-the-cache-is-down` (Runtime Error on `view-while-the-cache-times-out`), `cache-fill-failure-not-caught` (Wrong Answer on `view-while-the-cache-is-down`), `cache-write-not-caught` (Wrong Answer on `upload-while-the-cache-is-down`) and `missing-view-wiring` (Wiring Error).
  `photos-only-in-the-cache` is now a Runtime Error on the visible `view-while-the-cache-times-out` (no store to fall back on), so `a-photo-views-after-the-cache-is-emptied` is listed in `UNGUARDED`. The generic `restart` and `cacheFlush` tests have no wrong design of their own and say so in `UNGUARDED_GENERIC`, for the same reasons as the paste bin's.
  **Correct designs** (`CORRECT`, run by `judgeCorrectDesigns.test.js`): the reference; counter names in base 62 with the photos kept in a SQL database (object storage has only `put` and `get`, so a counter two servers share needs a database with `update_if`); one server for both endpoints written as folders with a helper file and a write-through cache (30 + 30 servers, it carries the `split_candidate` hint, which is advice); and the reference with no CDN.

#### 8.8.7 leaderboard (the ninth problem)

`content/problems/leaderboard.json`, `content/judges/leaderboard.json`, `backend/test/calibration/leaderboard.js`. **Medium**: the owner's statement for tech.katta.cc (the Uber Eats quiz game during cricket matches (the owner's source says Zotato), a thousand games at once, a top-100 list at most 5 seconds old) is kept, and it is the first problem about **an index and a short cache lifetime**: the lists are read by game while the scores are keyed by player, and a thousand lists take every read. Nothing in the judge core changed: the SDK's cache (it has no sorted set, as the owner's statement says) and the SQL store's `index()` with its full-scan cost (§7.3) carry it, and the problem's own `scale` list carries the cache restart.
The page's `_why` lists every figure that changed from the owner's file. The figures and why:

- **Peak 8,400 requests a second** (8,000 `get_top`, 400 `submit_score`, 20 to 1 as the owner's), not his 24,000 reads and 1,200 submits (25,200). A server is rated 500 a second and the caps allow 60 instances a part, so his figure at the judge's 3 x rush could not be served by any design. His figure is exactly 3 x this one, so the `rush-hour` test sends his 24,000 and 1,200 a second, and the page says so in its `Busiest minute` row.
- **Latency 120 ms to read a list** (the owner's 99th percentile), **200 ms to submit** (not his: he gives none). 36 + 36 list servers are 67 % busy at the rush and hold; 27 + 27 (89 %) miss 120 ms (`tight-servers`). **Headroom 2 x**.
- **Cache**: `hitRatio` 0.99, `workingSet` 1,000 (the games running at once; his 10 lakh players are rows, not lists) and `ttlFullSeconds` 4, the owner's `ttl_s` 4: the 5 seconds the page allows less the second an asynchronous replica may be behind (the judge does not model the lag, so the second only shows in the cache's file). A cache that lives 4 seconds or longer earns the full ratio, one that lives a second a quarter of it, and one that lives a minute earns it in full and fails the freshness scenario instead (`minute-ttl`).
- **Caps** `instances 60, shards 3, replicas 1, nodes 3, partitions 16`. A SQL shard takes 1,000 writes and 5,000 reads a second (10,000 with a replica), so three shards take 3,000 and 30,000: the rush's 1,200 submits need more than one shard (his `medium-db`, the `one-shard` wrong design), 24,000 reads with no cache overload even three shards with a replica (`no-cache`, also at the caps), and a list built with no index is a full scan of 100 reads (`no-index`, also at the caps: at the rush the misses are 240 a second, 24,000 reads).
- **The cache restart** (the owner's `t05-cold-cache`) is the problem's own hidden chaos test `the-cache-restarts`: one cache node is killed for 15 seconds at the rush (3 x), so half the lists go cold and the store takes about 13,000 reads a second on top of the writes; no error may pass 0.1 % (his availability 0.999). The reference answers it with the store 84 % busy only because its replica serves reads: with `readFromReplicas` off the store is over 100 % (`misses-read-the-primary-only`). A cache of one node is a single point of failure for the judge (`one-down`: no list has a path through it), so the owner's flush of the whole cache is the node that restarts here. His `t03` (a server dies) and `t04` (the database fails) are `one-down` and `zone-down`. The generic chaos tests are not in the list: this one is the story's.
- **Added to the owner's `SUBMIT_SCORE`, and why.** A player has one score and a new one replaces the old (his table is `scores(player_id pk, game_id, score)`); a player who starts another game leaves the first game's list (he says a player plays in one game at a time); equal scores are listed by player id, the lower first (he does not say how ties are ordered, and two correct designs must not list one set of scores differently); a game nobody has scored in has an empty list; and `submit_score` answers with the player, the game and the score, which a test can read. It is `idempotent`: the owner's "the player's next answer resends it" makes a repeat the same set.
- **Not modelled, so not graded:** the budget (no price per part, §12) and with it the owner's `big-everything: Over Budget`; a replica that is behind (his `sync=false`); his 99.9 % and 95 % availability (the failure and chaos tests stand for them). His `no-index: Too Slow` and `no-cache` and `medium-db: Overloaded` are Doesn't Scale on `rush-hour`.
- **Endpoints and rules** (2026-12-20). Both functions have `http`, so the problem has the LLD screen: `POST /games/{game_id}/scores` (`submit_score`; `invalid_score` 400, a score below zero) and `GET /games/{game_id}/top` (`get_top`; no error: a game nobody has scored in is an empty list, so there is no `not_found`). The statement has an Endpoints section with every field, response and error.
  Zero is a score. A refused score changes nothing: no player moves and no list shows it. The judge never forces one answer: a table keyed by player with an index on game, a list rebuilt on a miss or cleared by the submit as well, one server or two, a full sort or a heap; what it forces is only what the statement says (ties by player id, the 100, a new score replacing the old even when lower, zero valid, the refusal, a cache that is only a shortcut). Each choice has a `_why` entry.
  `submit_score` is `idempotent` (a repeat sets the same score), so the retry-after-a-database-error test is derived by hand as well (below).
- **Scenarios.** Visible: `a-score-shows-in-the-top-list`, `an-empty-game-has-an-empty-list`, `the-highest-score-comes-first` (four players, two tied), `a-new-score-replaces-the-old`, `games-keep-their-own-lists`, `a-negative-score-is-refused` (`invalid_score`), `a-list-is-at-most-5-seconds-old` (read, submit a better score, 6 seconds later the list shows it) and `list-while-the-cache-times-out` (§5.3.1).
  Hidden: `only-the-top-100-are-listed` (110 players), `a-player-who-moves-to-another-game-leaves-the-old-list` (state an earlier submit leaves), `a-list-survives-the-cache-being-emptied`, `a-refused-score-changes-nothing` (a player who sends -5 for another game stays where they were, a new player is not listed), `zero-is-a-valid-score`,
  `a-lower-score-replaces-the-old`, `list-while-the-cache-is-down` (the cache fails for three calls: the read, the fill after it and the next read), `submit-while-the-cache-is-down` (for a design whose submit touches the cache) and `submit-retry-after-a-database-error` (`orOk`; it guards no wrong design alone: one store call fails and the next works, so a one-row set cannot be torn by it, and it is in `UNGUARDED`).
- **Calibration.** The reference (two zones with 36 list servers and 4 submit servers in each, one SQL database of 3 shards and 1 replica, one two-node cache of 1,000 lists that lives 4 seconds) is Accepted with no hint and holds 3 x on Submit (4.49 x on Run). Wrong designs and their verdicts: `no-index`, `no-cache` (each also at the caps), `one-shard` and `tight-servers` (Doesn't Scale on `rush-hour`),
  `one-database-no-replica` and `one-cache-node` (Not Fault Tolerant on `one-down`), `misses-read-the-primary-only` (Not Fault Tolerant on `the-cache-restarts`), `all-servers-in-one-zone` (Not Fault Tolerant on `zone-down`), `minute-ttl` (Wrong Answer on `a-list-is-at-most-5-seconds-old`), `scores-add-up` (`a-new-score-replaces-the-old`), `lowest-score-first` and `equal-scores-in-arrival-order` (`the-highest-score-comes-first`),
  `scores-kept-in-a-python-variable` (`a-score-shows-in-the-top-list`), `the-whole-game-is-listed` (`only-the-top-100-are-listed`), `a-row-for-each-player-and-game` (`a-player-who-moves-to-another-game-leaves-the-old-list`), `scores-only-in-the-cache` (Runtime Error on `list-while-the-cache-times-out`: no database to fall back on, so `a-list-survives-the-cache-being-emptied` is in `UNGUARDED`) and `missing-cache-wiring` (Wiring Error).
  Added with the endpoints: `negative-score-accepted` and `invalid-score-answered-with-422` (Wrong Answer on `a-negative-score-is-refused`; the second says the status it expected), `zero-refused` (`zero-is-a-valid-score`), `refused-score-checked-after-the-write` (`a-refused-score-changes-nothing`), `best-score-kept` (`a-lower-score-replaces-the-old`), `empty-game-is-not-found` (`an-empty-game-has-an-empty-list`),
  `no-fallback-when-the-cache-is-down` (Runtime Error on `list-while-the-cache-times-out`), `cache-fill-failure-not-caught` (`list-while-the-cache-is-down`) and `clearing-failure-not-caught` (`submit-while-the-cache-is-down`).
  **Correct designs** (`CORRECT`, run by `judgeCorrectDesigns.test.js`): the reference; one whose submit also clears the cached lists it changed (the game's own and the one a player left; the judge's declared hit ratio does not see the cost of that, which is the page's hint 3, so it is correct by its answers and not by its price); and one server for both endpoints written as folders with a helper file and a heap for the best 100 (40 + 40 servers; it carries the `split_candidate` hint, which is advice).
  The generic `restart`, `cacheFlush` and `retry` tests have no wrong design of their own and say so in `UNGUARDED_GENERIC`: a design that loses scores at a restart already fails on the first scenario, the cache-only design fails the visible `list-while-the-cache-times-out` first (Runtime Error), and adding scores up fails the visible replace scenario before the derived retry.

#### 8.8.8 ticket-booking (the tenth problem)

`content/problems/ticket-booking.json`, `content/judges/ticket-booking.json`, `backend/test/calibration/ticketBooking.js`. **Hard**: the owner's statement for tech.katta.cc (Zotato's IPL final, a seat map read by lakhs of fans at 10 am, a seat never sold twice) is kept, and it is the first problem about **contention**: two fans ask for one seat, and the database, not the cache, must say who gets it.

**Nothing in the judge core changed.** The judge runs one call at a time (the engine is synchronous, §5.3), so it cannot interleave two bookings, but it does not need to: the mistake the story is about is deciding from a seat map that is up to 2 seconds old, and that is an *order* a scenario can write (the map is read and cached, a fan books the seat, a second fan with the old map asks for it: `a-stale-seat-map-cannot-sell-a-seat-twice`). The check is the store's own: the seat is the table's key, so a second `insert` of it raises `DuplicateKeyError` (the primary refusing it is the owner's "checked at the database"), and a conditional write on a row that already exists is `update_if` (§3.2). A check-then-write that is atomic in the judge but would race on real servers cannot be told from the right design here, and the page does not claim it can. The page's `_why` lists every figure that changed from the owner's file. The figures and why:

- **Peak 3,067 requests a second** (about 2,660 `get_seats`, 400 `book_seat` and 3 `get_booking`), not his 8,000 reads and 1,200 bookings (9,200). A server is rated 500 a second, a SQL shard takes 1,000 writes, and the generic rush-hour test is 3 x the peak: his figure at 3 x would need 4 shards, and at 1 x a design with no cache would almost hold. His figure is 3 x this one, so `rush-hour` sends his 8,000 and 1,200 a second, and the page says so in its `10 am rush` row.
- **Latency 150 ms for the map and 250 ms to book** (the owner's), 250 ms for `get_booking` (not his, so it adds no row). 12 + 12 map servers are 67 % busy at the rush and hold; 9 + 9 (89 %) miss 150 ms (`tight-servers`). **Headroom 2 x**.
- **Cache**: `hitRatio` 0.95, `workingSet` 5,000 (his 5,000 shows) and `ttlFullSeconds` 2, his `ttl_s` 2 and the page's freshness. A cache that lives 2 seconds or longer earns the full ratio, one that lives a second half of it, and one that lives a minute earns it in full and fails the freshness scenario instead (`long-ttl`).
- **Caps** `instances 60, shards 2, replicas 1, nodes 3, partitions 16`. A SQL shard takes 1,000 writes and 5,000 reads a second (10,000 with a replica), so two shards take 2,000 and 20,000: the rush's 1,200 bookings need more than one shard (his `medium-db`, the `one-shard` wrong design), about 8,000 uncached reads on top of them fill both (`no-cache`, also at the caps: 40 % + 60 % of the capacity), and a map built with no index is a full scan (`no-index`, also at the caps, over its latency target already at the peak). The reference's database is 63 % busy at the rush.
- **The cache restart** (his `t05-cold-cache`) is the problem's own hidden chaos test `the-cache-restarts`: one cache node is killed for 15 seconds at the rush, so half the maps go cold and the store takes the misses on top of the bookings, 82 % busy because its replica serves reads; with `readFromReplicas` off it is over 100 % (`misses-read-the-primary-only`). His `t03` and `t04` are `one-down` and `zone-down`.
- **Added to the owner's `BOOK`, and why.** The judge starts every scenario with empty stores, so the map lists the seats that are *sold*, in seat order (every other seat is free) and no show has to be created first; a booking answers with the booking id, show, seat and fan; a fan who asks again for the seat they hold gets the same booking (`book_seat` is `idempotent`); a taken seat is refused with `seat_taken`; and **`get_booking`** (share 0.001, `not_found` for an unknown id) is added, because reading a booking by its id is the only way a test can check that booking ids never repeat.
- **Not modelled, so not graded:** the budget (no price per part, §12) and with it his `big-everything: Over Budget`; a replica that is behind (his `sync=false` and `async-replica: Data Lost`: a confirmed booking is graded by the cache-emptied and restart tests and by the replica every part needs); his 99.9 % and 95 % availability (the failure and chaos tests stand for them); the day-before test (500 and 50 a second).
- **Scenarios.** Visible: `a-booking-takes-the-seat`, `an-unsold-show-has-an-empty-map`, `a-taken-seat-is-refused`, `a-stale-seat-map-cannot-sell-a-seat-twice` (the heart), `a-retry-is-the-same-booking`, `a-seat-map-is-at-most-2-seconds-old`, `shows-keep-their-own-seat-maps` and `a-booking-can-be-looked-up`.
  Hidden: `booking-ids-never-repeat` (twelve bookings in two shows, each id must open its own seat), `a-refused-fan-leaves-the-first-booking-alone` (state a refused booking must not change) and `a-booking-survives-the-cache-being-emptied`.
- **Calibration.** The reference (two zones with 12 map servers and 4 booking servers in each, one SQL database of 2 shards and 1 replica, one two-node cache of 5,000 maps that lives 2 seconds) is Accepted with no hint and holds 3 x on Submit (4.49 x on Run). Wrong designs and their verdicts: `long-ttl` (Wrong Answer on `a-seat-map-is-at-most-2-seconds-old`), `one-shard` and `tight-servers` (Doesn't Scale on `rush-hour`), `no-cache` (also at the caps) and `no-index` (also at the caps, on `peak`), `one-database-no-replica` and `one-cache-node` (Not Fault Tolerant on `one-down`), `misses-read-the-primary-only` (on `the-cache-restarts`), `all-servers-in-one-zone` (on `zone-down`), `seats-sold-from-the-stale-map` (Wrong Answer on the heart scenario), `last-booking-wins` (`a-taken-seat-is-refused`), `a-retry-is-told-the-seat-is-taken` (`a-retry-is-the-same-booking`), `refused-fan-takes-the-seat-over` (`a-refused-fan-leaves-the-first-booking-alone`), `ids-from-a-counter-in-a-variable` and `ids-from-a-tiny-space` (`booking-ids-never-repeat`), `bookings-only-in-the-cache` (`a-booking-survives-the-cache-being-emptied`), `bookings-kept-in-a-python-variable` (`a-booking-takes-the-seat`) and `missing-cache-wiring` (Wiring Error).
  The generic `restart`, `cacheFlush` and `retry` tests have no wrong design of their own and say so in `UNGUARDED_GENERIC`: a design that loses bookings at a restart already fails on the first scenario, the cache-only design fails the problem's own hidden test first, and a refused or changed retry fails the visible retry scenario before the derived one.

#### 8.8.9 chat-message-store (the eleventh problem)

`content/problems/chat-message-store.json`, `content/judges/chat-message-store.json`, `backend/test/calibration/chatMessageStore.js`. **Hard**: the owner's statement for tech.katta.cc (Zotato's delivery partners and customers chatting while an order is on its way, crores of short chats, 12,000 sends and 10,000 chat reads a second at dinner time) is kept, and it is the first problem about **a wide-column store, the order of a conversation and a send that may be retried**: a chat is read by its id, its messages must stay in the order they were sent, and a send whose answer was lost is asked again and must not be saved twice.

**Nothing in the judge core changed.** The SDK's wide-column store (`insert`, `get`, `find` by an `index()`, `find_one`; the cluster model of 10,000 reads and 20,000 writes a node), the `unique()` field that refuses a repeat, `idempotent` functions and the derived retry test carry it, and the problem's own `scale` list carries the node that dies. The page's `_why` lists every figure that changed from the owner's file. The figures and why:

- **Peak 7,333 requests a second** (about 3,333 `get_messages`, 4,000 `send_message` and 7 `get_message`), not his 10,000 reads and 12,000 sends (22,000). A server is rated 500 a second and the generic rush-hour test is 3 x the peak: his figure at 3 x would need more servers than the caps allow. His figure is 3 x this one, so `rush-hour` sends his 10,000 and 12,000 a second, and the page says so in its `Dinner rush` row.
- **Latency 150 ms** for all three functions (the owner's p99; `get_message` has none of his, so it takes the same). 32 + 32 servers are 69 % busy at the rush and hold; 24 + 24 (92 %, about 210 ms) miss it (`tight-servers`). **Headroom 2 x**.
- **No cache, no `hitRatio`**: the owner's read has `read_your_writes` true and `cdn_ok` false, so a sender must see their message at once. A cache a design adds earns nothing in the scale tests and has to pass `you-see-your-own-message-at-once` (`reads-from-a-stale-cache`).
- **Caps** `instances 60, shards 3, replicas 1, nodes 8, partitions 16`. A SQL shard takes 1,000 writes a second, so three shards take 3,000 against the 4,000 sends of the *peak* (`sql-messages`, 145 % busy at the peak, also at the caps: his `sql-messages: Overloaded`). A wide-column node takes 10,000 reads and 20,000 writes: the reference's 4 nodes are 14 % busy at the peak, 42 % at the rush and 56 % with one node lost. 2 nodes are 84 % busy at the rush and 168 % when one dies (`two-storage-nodes`); 1 node is 168 % at the rush (`one-storage-node`). A chat looked up with no `index()` is a full scan of 100 reads (`no-index`, 837 % busy at the peak with 4 nodes and 419 % with 8, also at the caps).
- **The node that dies** (his `t04`) is the problem's own hidden chaos test `a-node-dies-in-the-rush`: one node of the store is killed from the 10th to the 40th second of the rush, and no error may pass 0.1 % from the first second. His `t03` is `one-down` and `zone-down`.
- **Added to the owner's `GET_MESSAGES` and `SEND_MESSAGE`, and why.** *Recent* is the latest 20, oldest first, in the order sent (the owner does not define the order of a chat, and two correct designs must not list one chat differently; message ids here are random, so the order is by the time sent, ties in the order written); a chat nobody has written in has an empty list; a send carries a **client message id** the app makes up, so the retry of a send (the usual case when a storage node dies mid-send) is the same message, and the pair *sender and client id* is what is unique, so two senders may pick one id; a send answers with the message id, chat, sender, text and time (`send_message` is `idempotent`); and **`get_message`** (share 0.001, `not_found` for an unknown id) is added because opening a message by its id is the only way a test can check that message ids never repeat.
- **Not modelled, so not graded:** the budget (no price per part, §12) and with it his `big-cluster: Over Budget`; how many copies a write waits for and a read asks (his `rf`, `w`, `r`: `one-copy-each-way: Wrong Answer`, `write-all-read-one: Unavailable` and `write-one-read-all: Data Lost` have no counterpart, and the page's last hint says so); his 99.9 % availability (the failure and chaos tests stand for it). His `random-ids: Wrong Answer` is Wrong Answer on `message-ids-never-repeat`.
- **Scenarios.** Visible: `a-sent-message-is-in-the-chat`, `an-empty-chat-has-no-messages`, `messages-come-in-the-order-they-were-sent`, `you-see-your-own-message-at-once` (the heart), `a-retry-is-the-same-message`, `chats-keep-their-own-messages` and `a-message-can-be-looked-up`.
  Hidden: `message-ids-never-repeat` (twelve messages in three chats, each id must open its own message), `senders-keep-their-own-client-ids`, `a-retry-keeps-the-message-where-it-was` (state a retry must not change: the clock moves between the send and the retry), `only-the-latest-20-are-listed` (25 messages) and `a-message-survives-the-cache-being-emptied`.
- **Calibration.** The reference (two zones with 32 servers in each, one wide-column cluster of 4 nodes, no cache) is Accepted with no hint and holds 3 x on Submit (4.35 x on Run, the servers first). Wrong designs and their verdicts: `sql-messages` and `no-index` (Doesn't Scale on `peak`, each also at the caps), `one-storage-node` and `tight-servers` (Doesn't Scale on `rush-hour`), `two-storage-nodes` (Not Fault Tolerant on `a-node-dies-in-the-rush`), `all-servers-in-one-zone` (on `zone-down`), `reads-from-a-stale-cache` (Wrong Answer on `you-see-your-own-message-at-once`), `messages-listed-by-id` and `newest-first` (`messages-come-in-the-order-they-were-sent`), `a-retry-saves-the-message-twice` (`a-retry-is-the-same-message`), `client-ids-are-shared-by-senders` (`senders-keep-their-own-client-ids`), `a-retry-moves-the-message-to-the-end` (`a-retry-keeps-the-message-where-it-was`), `the-whole-chat-is-listed` (`only-the-latest-20-are-listed`), `ids-from-a-counter-in-a-variable`, `ids-from-a-tiny-space` and `ids-restart-in-every-chat` (`message-ids-never-repeat`), `messages-only-in-the-cache` (`a-message-survives-the-cache-being-emptied`), `messages-kept-in-a-python-variable` (`a-sent-message-is-in-the-chat`) and `missing-store-wiring` (Wiring Error).
  The generic `restart`, `cacheFlush` and `retry` tests have no wrong design of their own and say so in `UNGUARDED_GENERIC`: a design that loses messages at a restart already fails on the first scenario, the cache-only design fails the problem's own hidden test first, and a retry that saves or moves the message fails the visible and hidden retry scenarios before the derived one.

#### 8.8.10 ind-vs-pak-live-score (the twelfth problem)

`content/problems/ind-vs-pak-live-score.json`, `content/judges/ind-vs-pak-live-score.json`, `backend/test/calibration/indVsPakLiveScore.js`. **Hard**: the owner's statement for tech.katta.cc (Zotato's last over of IND vs PAK, three crore fans, a score that may be 5 seconds old, an origin that must survive its cache restarting mid-over) is kept, and it is the first problem about **a read spike on a handful of keys**: a few scores answer almost every read, so the cache's lifetime is both the freshness and the shield of the store.

**Nothing in the judge core changed.** The SDK's cache with its `hitRatio`, `workingSet` and `ttlFullSeconds` (§5.4), the SQL store's replica that serves reads, `idempotent` functions and the problem's own `scale` list carry it. What the judge cannot grade is the owner's lesson that a **CDN** absorbs the spike: its CDN passes requests through without credit (§5.5), so every request reaches a server and the CDN is drawn but not graded (his `no-cdn: Overloaded` is the `no-cache` wrong design here, and a design without a CDN is not told it is wrong). The page's `_why` lists every figure that changed from the owner's file. The figures and why:

- **Peak 12,500 requests a second** (12,499 `get_score` and 1 `update_score`; shares 0.99992 and 0.00008), not his 5 lakh reads and one update a second. A server is rated 500 a second and the caps allow 60 of a kind, so his last over could be served by no design here. 12,500 is a fortieth of his, picked so that the store matters: a design with no cache sends 12,499 reads a second to one shard and its replica, which answer 10,000. His last over is the judge's peak (1 x), so there is no 3 x rush test and the generic five are replaced by the problem's own list; his toss (a tenth of it, where the budget is checked) is not tested.
- **Latency 250 ms** for both functions (his p99; he gives none for the update). A read is about 41 ms with no queueing and is still inside 250 ms at 96 % busy (13 + 13 servers, 212 ms), so a design that is too thin fails on the busy figure, not on the latency (`thin-origin`: 12 + 12 servers, 104 % busy). His median of 10 ms is not graded (one target a function). **Headroom 2 x**: the reference's 44 + 44 servers are 28 % busy at the peak and hold 3.5 x on Run.
- **Cache**: `hitRatio` 0.99, `workingSet` 10 (his `distinct_keys`) and `ttlFullSeconds` 2, his `ttl_s`. Updates do not clear the cache: the 2 seconds are the freshness (a CDN's 2 more would make 4 of the 5, which the judge does not model).
- **Caps** `instances 60, shards 1, replicas 1, nodes 3, partitions 16`. One shard with a replica answers 10,000 reads a second, so no cache is 125 % busy at the peak (`no-cache`, also at the caps). **The cache restart** (his `t04`) is the problem's own hidden chaos test `the-cache-restarts`: one cache node is killed from the 10th to the 25th second at the peak, half the scores go cold and the store takes about 6,300 reads a second, 63 % busy because its replica reads; with `readFromReplicas` off it is over 100 % (`misses-read-the-primary-only`, his `primary-only`). His `t03` (a server dies) and `t05` (the primary fails) are `one-down` and `zone-down`.
- **Added to the owner's `GET_SCORE` and `UPDATE_SCORE`, and why.** A match nobody has scored is `not_found` (he does not say); the score is text with the time it was updated (his table has `match_id`, `score` and `updated_at`); an update replaces the old score and answers with the score as it is now (`update_score` is `idempotent`, a retry is the same row).
- **Not modelled, so not graded:** the CDN; the budget (no price per part, §12) and with it his `big-origin: Over Budget`; his median of 10 ms; how many copies a write waits for (his `sync=true`); his 99.9 % availability (the failure and chaos tests stand for it).
- **Scenarios.** Visible: `an-update-shows-the-score`, `a-match-nobody-scored-is-not-found`, `a-new-score-replaces-the-old`, `matches-keep-their-own-scores`, `the-score-says-when-it-was-updated` and `a-score-is-at-most-5-seconds-old` (the heart: read, update, 6 seconds later the read shows it).
  Hidden: `a-score-survives-the-cache-being-emptied`, `a-first-score-shows-within-5-seconds` (a read that found no score, then the first update) and `the-time-moves-with-each-update` (state an update must change).
- **Calibration.** The reference (a CDN and a load balancer in front, two zones with 44 score servers and 2 scorer servers in each, one SQL database of 1 shard and 1 replica, one two-node cache of 100 scores that lives 2 seconds) is Accepted with no hint and holds 3 x on Submit (3.51 x on Run). Wrong designs and their verdicts: `no-cache` (Doesn't Scale on `peak`, also at the caps) and `thin-origin` (Doesn't Scale on `peak`), `one-database-no-replica` and `one-cache-node` (Not Fault Tolerant on `one-down`), `misses-read-the-primary-only` (on `the-cache-restarts`), `all-servers-in-one-zone` (on `zone-down`), `minute-ttl` (Wrong Answer on `a-score-is-at-most-5-seconds-old`), `later-scores-are-dropped` (`a-new-score-replaces-the-old`), `one-cache-key-for-every-match` (`matches-keep-their-own-scores`), `stamped-with-the-time-of-the-read` (`the-score-says-when-it-was-updated`), `a-missing-score-is-remembered` (`a-first-score-shows-within-5-seconds`), `an-update-keeps-the-old-time` (`the-time-moves-with-each-update`), `scores-only-in-the-cache` (`a-score-survives-the-cache-being-emptied`), `scores-kept-in-a-python-variable` (`an-update-shows-the-score`) and `missing-cache-wiring` (Wiring Error).
  The generic `restart`, `cacheFlush` and `retry` tests have no wrong design of their own and say so in `UNGUARDED_GENERIC`: a design that loses scores at a restart already fails on the first scenario, the cache-only design fails the problem's own hidden test first, and refusing an update for a match that has a score fails the visible replace scenario before the derived retry.

#### 8.8.11 restaurant-search (the second problem, refined with the endpoints)

`content/problems/restaurant-search.json`, `content/judges/restaurant-search.json`, `backend/test/calibration/restaurantSearch.js`. **Medium**: the Uber Eats search of the first judge files (§8.8), refined on 2026-12-20 to the shape of the leaderboard (§8.8.7) and the rate limiter: every function has an `http` endpoint, the statement has an Endpoints section, the rules a test needs are written on the page and each has a test and a wrong design. The judge core did not change. Traffic, latency targets, headroom and the under-a-minute freshness are unchanged; the page's and the judge file's `_why` say why each choice is what it is.

- **Endpoints and errors.** `GET /restaurants/search` (`search`; query and area in the query string; `empty_query` 400), `PUT /restaurants/{restaurant_id}` (`list_restaurant`; `empty_menu` 400, `invalid_eta` 400) and `PUT /restaurants/{restaurant_id}/open` (`set_open`; `unknown_restaurant` 404). All answer 200. PUT because a listing and an open or close set what the restaurant has, so sending either twice is the same. An area nobody delivers to, a search that finds nothing and a restaurant id that is new are not errors (there is no list of areas or restaurants to look them up in). A reader may write routes or plain functions.
- **Rules added to the page, and why.** A search matches a whole dish or one word of a dish, capitals and spaces ignored, the area compared exactly (the engine finds by equality, so the reference keeps one row for each whole dish and each word of it). A restaurant is shown once, ranked by whole-dish match first, then the soonest delivery, then the name, then the id (the old page said "text match, distance and estimated delivery time"; distance is not modelled, the delivery time carries it; ties by name and id so two correct designs never list one set of restaurants differently). `query` in the answer is the words as searched. A listing replaces everything (name, delivery time, area and every dish), keeps a closed restaurant closed, answers with the number of **different** dishes and is refused with nothing stored when it has no dish (blank dishes dropped) or a delivery time below 1. An open or close of an unknown restaurant is refused. A change, an open or close and a move are searchable within a minute.
- **The judge never forces one answer.** Not forced: one row for each dish and word with a kind, or for each restaurant and term with the rank stored; the matches merged in the service or not; one kind of server or two; routes or plain functions; a cache life from 30 to 55 seconds. Forced: only what the page says, and a cache that is only a shortcut (the reference catches `katta.Unavailable` and `katta.Timeout` on the read and on the keeping of an answer and goes on as a miss; only `search` touches the cache, so there is no submit-while-the-cache-is-down test).
- **Scenarios.** Visible (11): `fastest-first`, `only-where-it-delivers`, `closed-restaurants-are-hidden`, `a-word-finds-a-dish`, `exact-dish-first`, `unknown-restaurant`, `a-listing-says-what-it-holds`, `an-empty-query-is-refused`, `a-menu-with-no-dish-is-refused`, `a-delivery-time-below-one-is-refused` (0 minutes) and `search-while-the-cache-times-out` (§5.3.1).
  Hidden (12): `menu-change-searchable-in-a-minute`, `reopened-shows-again`, `area-is-part-of-the-search`, `spaces-and-capitals` (also the `query` of the answer), `a-dish-listed-twice-counts-once`, `a-blank-dish-is-no-dish`, `one-minute-is-a-valid-delivery-time` (the boundary), `a-refused-listing-changes-nothing` (the checks come before the delete; 61 seconds pass so no cache can hide it), `a-new-menu-keeps-the-restaurant-closed`, `relisting-replaces-the-details`, `equal-times-are-ordered-by-name-then-id` and `search-while-the-cache-is-down` (three failed cache calls: the read, the keeping and the next read). Every hidden test is failed by a wrong design, so `UNGUARDED` is empty. `list_restaurant` and `set_open` are `idempotent` but carry no idempotency key, so no hand-written retry-after-a-database-error test is added (a listing is a delete and many inserts; the retry mends a half listing, but the page does not promise it).
- **Calibration.** The reference (two zones with 14 search servers and 1 listing server in each, one search engine, one two-node cache that keeps an answer 30 seconds) is Accepted with no hint and holds 3 x on Submit (3.59 x on Run). Wrong designs and their verdicts: `listings-in-a-python-dict` (`closed-restaurants-are-hidden`), `state-on-an-imported-class` (Compile Error), `state-through-an-alias` (Runtime Error), `ranking-ignores-delivery-time` (`fastest-first`), `closed-restaurants-shown`, `only-whole-dishes-match` (`a-word-finds-a-dish`), `word-and-dish-ranked-alike` (`exact-dish-first`), `equal-times-in-listing-order`, `words-not-normalised` and `query-echoed-as-typed` (`spaces-and-capitals`), `cache-key-ignores-the-area`, `cache-lives-five-minutes` and `old-dishes-stay-listed` (`menu-change-searchable-in-a-minute`), `details-kept-from-the-first-listing`, `reopening-ignored`, `relisting-reopens`, `dishes-counted-as-sent`, `empty-query-answers-nothing` and `empty-query-answered-with-422` (`an-empty-query-is-refused`; the second is written as a route and says the status it expected), `menu-with-no-dish-listed`, `blank-dishes-are-dishes`, `delivery-time-never-checked` and `zero-minutes-accepted` (`a-delivery-time-below-one-is-refused`), `one-minute-refused`, `refused-listing-checked-after-the-delete`, `unknown-restaurant-accepted` and `unknown-restaurant-answered-with-400` (`unknown-restaurant`), `no-fallback-when-the-cache-is-down` (Runtime Error on `search-while-the-cache-times-out`), `cache-fill-failure-not-caught` (`search-while-the-cache-is-down`), `search-without-an-index` and `no-cache` (Doesn't Scale on `peak`, each also at the caps), `one-cache-node` (Not Fault Tolerant on `one-down`), `cache-node-loss-takes-the-engine-down` (`part-dies`, with the problem's own rush of 2 x) and `missing-arrow` (Wiring Error).
  **Correct designs** (`CORRECT`, run by `judgeCorrectDesigns.test.js`): the reference; one row for each restaurant and term with the rank stored in the row (a search has nothing to merge); one kind of server for all three endpoints written as folders with a helper file and served as routes with the contract's statuses (20 + 20 servers; it carries the `split_candidate` hint, which is advice); and one whose answers are kept 55 seconds, the longest life the page's minute allows.
  The generic `restart`, `cacheFlush` and `retry` tests have no wrong design of their own and say so in `UNGUARDED_GENERIC`.

#### 8.8.12 order-status-updates (the first problem, refined with the endpoints)

`content/problems/order-status-updates.json`, `content/judges/order-status-updates.json`, `backend/test/calibration/orderStatus.js`. **Easy**: the Uber Eats order status problem of the first judge files (§8.8), refined on 2026-12-20 to the shape of the leaderboard (§8.8.7) and the restaurant search (§8.8.11): every function has an `http` endpoint (so the problem has the LLD screen), the statement has an Endpoints section and a Hints section, and each rule a test needs is written on the page and has a test and a wrong design. The judge core did not change. Traffic (1,000 requests a second, 690 status reads, 250 history reads, 40 changes, 20 new orders), latency targets, headroom and the caps are unchanged; the judge file's `_why` says why each choice is what it is.

- **Endpoints and errors.** `POST /orders` (`place_order`; `invalid_order` 400 for a blank customer, restaurant or key, `key_reused` 409), `GET /orders/{order_id}/status` (`get_status`; `not_found` 404), `GET /orders/{order_id}/history` (`get_history`; `not_found` 404) and `PUT /orders/{order_id}/status` (`update_status`; `invalid_status` 400, `not_found` 404, `bad_transition` 409). All answer 200, a placed order too (a retried request answers the same order, so a client cannot tell a first request from a retry by the status). PUT because an update sets the order's status and sending it twice is the same as once. A reader may write routes or plain functions.
- **Rules added to the page, and why.** An order is placed once for one key: the same key with the same customer and restaurant answers the same order, and the same key for another customer or restaurant is refused (`key_reused`: answering with the first would show a customer someone else's order). A blank customer, restaurant or key (empty or only spaces) is refused with nothing stored. A status that is none of the five is `invalid_status` and a real status that is not the next is `bad_transition` (skipped, taken back or after delivered); sending the status the order already has is not an error, changes nothing and is not announced again. The history of an order that does not exist is `not_found` (an order id only ever comes from `place_order`; it used to be an empty list). The cache is only a shortcut: a status shows and an update is accepted while the cache does not answer, and an update never leaves the old status in the cache when it can help it. A request with both an unknown order and an unknown status may answer either code, and no test combines them.
- **The judge never forces one answer.** Not forced: one row for each order and each event, or one row for each order with its history inside it; the cache dropped or written through by an update, or no cache at all (690 reads a second are small for a store with two replicas); the seq stored or counted; the notified-once flag on the event or in a table of its own; one kind of server or two; routes or plain functions. Forced: only what the page says, and a cache that is only a shortcut (the reference catches `katta.Unavailable` and `katta.Timeout` on the read and on the keeping of a status, and on the dropping of it overwrites the entry instead).
- **Scenarios.** Visible (10): `place-order-starts-placed`, `status-moves-forward`, `history-is-in-order`, `push-per-change`, `steps-cannot-be-skipped` (also checks that the refused update changed nothing), `an-unknown-order-is-not-found` (the three calls that take an order id), `an-unknown-status-is-refused`, `a-blank-order-is-refused`, `a-key-belongs-to-one-order` and `get-status-while-the-cache-times-out` (§5.3.1).
  Hidden (9): `status-is-never-stale`, `orders-stay-apart`, `a-repeated-update-changes-nothing`, `a-step-back-is-refused`, `the-whole-journey` (all five statuses), `a-refused-order-changes-nothing` (the check comes before the write: a refused order must not leave its key behind), `get-status-while-the-cache-is-down` (three failed cache calls: the read, the keeping and the next read), `a-change-shows-at-once-when-the-cache-fails` (the cache fails on the update's first call to it, after the status was cached: the update must be accepted and the next read must show the new status) and `place-order-retry-after-a-database-error` (`orOk`; `place_order` is the one idempotent call with a key; it guards no wrong design alone, one store call fails and the next works, so it is in `UNGUARDED`). `update_status` is idempotent without a key (a repeat is a no-op), so it has no hand-written retry-after-a-database-error test.
- **Calibration.** The reference (two zones with 5 customer servers and 2 courier servers in each, one SQL database of 1 shard and 1 replica, one two-node cache that keeps a status 30 seconds, a queue and two notifiers) is Accepted with no hint. Wrong designs and their verdicts: `orders-in-a-python-dict` (`place-order-starts-placed`), `state-on-an-imported-class` (Compile Error), `state-through-an-alias` (Runtime Error), `no-idempotency-check` (Runtime Error on `a-key-belongs-to-one-order`: the second insert breaks the unique key), `cache-never-invalidated` (`status-is-never-stale`), `status-only-in-the-cache` (Runtime Error on the visible cache-timeout test: no store to fall back on), `push-sent-again-on-a-repeat-delivery` (`generic-duplicate-push-per-change`), `repeated-update-refused` and `repeated-update-announced-again` (`a-repeated-update-changes-nothing`), `history-without-an-index` (Doesn't Scale on `peak`, also at the caps), `one-database-no-replica` (Not Fault Tolerant on `one-down`), `one-small-server` (Doesn't Scale on `peak`) and `missing-arrow` (Wiring Error).
  Added with the endpoints: `blank-order-accepted` (`a-blank-order-is-refused`), `refused-order-checked-after-the-write` (`a-refused-order-changes-nothing`), `key-reuse-ignored` (`a-key-belongs-to-one-order`), `unknown-order-history-is-empty` (`an-unknown-order-is-not-found`), `unknown-status-is-a-bad-transition` (`an-unknown-status-is-refused`), `bad-update-stored-before-it-is-refused` and `bad-transition-answered-with-400` (`steps-cannot-be-skipped`; the second is written as a route and says the status it expected), `one-step-back-allowed` (`a-step-back-is-refused`), `on-the-way-missing` (`the-whole-journey`), `no-fallback-when-the-cache-is-down` (Runtime Error on `get-status-while-the-cache-times-out`), `cache-fill-failure-not-caught` (`get-status-while-the-cache-is-down`), and `clearing-failure-not-caught` and `clearing-failure-leaves-the-old-status` (`a-change-shows-at-once-when-the-cache-fails`).
  **Correct designs** (`CORRECT`, run by `judgeCorrectDesigns.test.js`): the reference; one with no cache at all; one row for each order with its history inside it (a change is one write), a cache that is written through and a table of the changes the customer was told of; and one kind of server for all four endpoints written as folders with a helper file and served as routes with the contract's statuses (5 + 5 servers; it carries the `split_candidate` hint, which is advice).
  The generic `restart`, `cacheFlush` and `retry` tests have no wrong design of their own and say so in `UNGUARDED_GENERIC`: a design that loses an order at a restart already fails on the first read, the cache-only design fails the visible cache-timeout test first, and a second order or a refused repeat fails `a-key-belongs-to-one-order` and `a-repeated-update-changes-nothing` before the derived retry tests run.

### 8.9 Generic tests

Most hidden tests are not about the problem: any design must survive a restart, an emptied cache, a client that retries and a
queue that delivers twice. The judge **derives** these from each problem's **visible** correctness scenarios
(`backend/judge/core/generic.js`), so no problem writes them and none drifts. All are hidden (§7.2), run after the problem's own
hidden tests, and have ids and titles like `generic-restart-<scenario id>` / `generic: survives restart (from <scenario title>)`.
The same file always gives the same list in the same order (kind after kind, scenario after scenario).

| Kind | Built by | Needs in the judge file |
|---|---|---|
| survives restart | `restart_services` put before the scenario's last step that reads (a call, `expect_query` or `deliver`) | nothing |
| survives cache flush | `flush_caches` put at the same place | nothing |
| retry applied once | every call to an `idempotent` function repeated with the same arguments; the repeat must return the same result (or fail with the same error); every later check is the scenario's own | `functions[].idempotent: true` |
| duplicate delivery | `duplicate_delivery` switched on before the first step for every `atLeastOnce` topic, in scenarios that `deliver`; checks unchanged | `topics: [{ "name": "order_events", "atLeastOnce": true }]` (the topic file's name) |

A scenario that is one call and its checks gets no restart or flush test (nothing has been stored yet). The step kinds are the
existing ones; a retry's "same result" is an `expect` of the first call's remembered result.

**Scale defaults.** A judge file with **no `scale` array** gets the generic five: `peak` (load 1), `rush-hour` (load 3, hidden),
`headroom` (stress, `minHeadroom` 2), `one-down` (failure `each_part`, 1) and `zone-down` (failure `each_zone`, 1, hidden). A
present array, even an empty one, wins and is the problem's own. Two **chaos** tests (`part-dies`, `slow-store`, §8.10) follow the five, with
their own switch, `generic.chaos`.

**The `generic` block** (optional) switches kinds off and tunes the scale defaults:

```json
"generic": { "restart": true, "cacheFlush": true, "retry": false, "duplicate": true,
             "scale": { "peak": 1, "rush": 3, "headroom": 2, "oneDown": 1, "zoneDown": 1 } }
```

Each switch is a boolean (on unless `false`); in `scale`, a number sets that test's figure and `false` leaves the test out, and
`"scale": false` leaves all five out. Test ids starting `generic-` are reserved.

**Calibration** (§8.4): every kind derived for a problem is the one some wrong design is stopped by, or is listed in the
design file's `UNGUARDED_GENERIC` with the reason.

**Groups.** Every test, in the public file (`tests.visible` / `tests.hidden`) and in a result (`results[]`, `scale.tests[]`,
`failed`), has `group`: `"generic"` for the ones above (the scale defaults too) and `"problem"` for the rest, so the page can show
two groups. A hidden test is still only `{ id, title, group }` (§7.2). A generic failure is the same combined hidden outcome
(Wrong Answer, its title), and a generic scale failure is Doesn't Scale / Not Fault Tolerant as any scale test.

### 8.10 Chaos over time

The tests of §5.5 are snapshots. A **chaos test** (`kind: "chaos"`, code in `backend/judge/core/{timeline,chaosTests}.js`) steps the
same model through **60 simulated seconds in 1 s steps** (`CHAOS_SECONDS`): each second routes that second's traffic with the
parts as the events left them, using the §5.5 rules (capacity, busy, latency) and no rule of its own. Queues carry backlog from
one second to the next: a handler gets what the requests leave free (requests are served first), arrivals minus that capacity is
the backlog, and a queue of messages is **drained** at 1 message or less. A synchronous part over capacity serves its capacity and
the excess **fails**; a function's error rate is the chance a run touches a part that fails it. Profiles and routes are computed
once; a (state, traffic) pair is analysed once, so a flat run costs a few passes, not 60.

```json
{ "id": "part-dies", "kind": "chaos",
  "traffic": { "shape": "spike", "scale": 1, "at": 20, "for": 10, "by": 2 },
  "events": [ { "at": 20, "until": 40, "kind": "kill", "target": "each_part" } ],
  "pass": { "maxErrorRate": 0.01, "recoverWithinS": 10, "drainWithinS": 20 } }
```

- **`traffic`** (optional, default flat at the peak): `flat {scale}`, `ramp {from, to}` over the run, `spike {scale, at, for, by}`.
- **Events** (1 to 6; `at` default 0, `until` default the end):
  `kill` removes a unit (the unit rules of a failure test; a zone target removes the zone; a cache node does not fail its callers,
  it **goes cold**: the hit ratio falls by its share of the keys, so the store behind it takes the misses, until `until` plus
  10 s of warm-up, `CHAOS_WARMUP_S`); `slow` multiplies a part's latency **and its busy figure** by `factor` (a request that takes 5 x as long
  holds its unit 5 x as long); `timeout` makes an outside service fail its calls (a function that calls it fails with that share of
  its runs; a handler that calls it stops, so its queue grows); `split` cuts the arrows between parts drawn in different zones (all of
  them, or those touching the zone named as target; a design with no zones has nothing to cut).
- **`target`**: `each_part` (one run per part on a request path that has a unit to lose, every failing run is named in the message), a part's id or
  name, a zone's id or label, a role or block (`store`, `cache`, `sql-database`), `busiest_<role or block>` (the busiest at the test's traffic)
  or, for `timeout`, an outside service of the judge file.
- **Pass criteria**: `maxErrorRate` (a share, 0.01 = 1 %, on **each function**) with `recoverWithinS`: after the first event starts, a
  function may be over the rate for that many seconds, and never before it or after; `drainWithinS`: every queue is drained that many
  seconds after the last event ends (an event with no `until` counts from its start). A deadline must fit in the 60 s.
- **Verdict**: **Not Fault Tolerant**, after the `failure` tests (so after Doesn't Scale, §7.1), naming the event, the function, the part and the
  number: "list_restaurant: 17.1 % of its requests fail 10 s after one node of rc is killed, the test allows 1 % after 10 s; index is over 100 % busy".
- **Generic defaults** (§8.9; a problem with its own `scale` array lists its own): `part-dies` (visible: kill `each_part` at 20 s until 40 s,
  `maxErrorRate` 0.01, `recoverWithinS` 10) and `slow-store` (hidden: `busiest_store` x5 for 20 s, drain within 20 s). Tune or switch off with
  `"generic": { "chaos": { "partDies": { "maxErrorRate": 0.01, "recoverWithinS": 10 }, "slowStore": { "factor": 5, "forS": 20, "drainWithinS": 20 } } }`;
  `false` for `chaos`, `partDies` or `slowStore` leaves it out. As the generic rush-hour test already bounds the busy figure, `slow-store` only
  bites on problems that lower their rush.
- **What is shown** (§7.2): **Run** returns exact per-second series in `scale.series[<test id>]`, labelled an estimate: for the part with the worst
  second (or the failing run): `parts[{part, name, busy[], queue[]?}]` (busy as a share, queue in messages), `functions[{name, targetMs, latency[], errorRate[]}]`,
  `events[]`, `traffic[]`, all 60 values each. **Submit** returns and stores the same shape in **bands** only (`bands: true`: busy 0 under 70 %,
  1 70-100 %, 2 over 100 %; queue 0 empty, 1 backlog; latency 0 within target, 1 over; errors 0 within the limit, 1 over). A hidden chaos test shows
  its title, status and message and has **no series**; `services/submissionResult.js` rebuilds the series from an allowlist and refuses one that is
  not in bands or belongs to a hidden test.
- **Cost**: O(seconds x functions x (parts + arrows)) per run, each state routed once; an `each_part` test is one run per part.
- **Calibration** (§8.4): the references pass both defaults; `cache-node-loss-takes-the-engine-down` (restaurant search, a problem that sets its
  rush to 2 x) is stopped by `part-dies` and by nothing else.

## 9. Storage

### 9.1 The files: a third half of the workspace

The workspace row (§3.3) gets `files: { doc, version, updatedAt }`, saved on its own, like `canvas` and `answer`:

- `doc` is `{ language: "python", files: { "<path>": "<text>" }, notes: { "<node id>": "<text>" } }` in the API, and is **stored as its canonical JSON
  text**, like `canvas.doc`: every path has a dot, and MongoDB refuses dots in field names. Paths match
  `^[a-z][a-z0-9_]{0,40}\.py$`.
- File text must be valid Unicode with no control characters other than tab, newline and carriage return (`400`
  naming the file and line; the editor strips them on paste). JSON writes other control characters as six bytes each,
  so this is what keeps a body within twice its files' size.
- Limits: 40 files, 20 KB each, 200 KB in all, counted in **UTF-8 bytes** of the file text and checked after parsing.
  Stored as given (code is not reformatted). Escaping in JSON can double the size of a body (newlines, quotes,
  backslashes), so the routes' body limits allow for that (§10).
- **Canvas nodes get two optional fields** (both added to the canvas validator's allowed node keys, `NODE_KEYS` in
  `backend/models/Canvas.js`, in step 2): `file`, a path in `files` (validated with the path pattern above; on compute, store, cache, topic and scheduler
  parts), and `app`, a client id matching `^[a-z][a-z0-9_]{0,31}$` (on client parts; the judge checks it against the
  problem's `clients`). `checkNode` in the same file must also copy both into the
  node it rebuilds (in a fixed key order, after `props`), or every save would drop them; a round-trip test covers it.
  They are strings, so they cannot be `props` (whose values are numbers and booleans, §3.3.3).
  Canvases saved today stay valid, so this stays **format 1**: the format number changes only when an old document
  would stop being valid.
- **Leaving the page:** the one keepalive request (§3.3) sends the canvas if it changed, else the answer, else the
  files if they changed and fit in 63 KB. Everything is in `localStorage` first, as now.
- **A description per part** (owner, 2026-12-16): `doc` also holds `notes: { "<node id>": "<text>" }`, a free-text box
  on every part where a reader can write what it does instead of (or before) writing code. Notes live in the files
  half while parts live in the canvas half, so they can drift apart for a while (a keepalive that sent only the
  canvas, a files save refused with 409). Each files save sends the whole `notes` map, and the page sends only the
  notes of parts on its current canvas, so a note left behind by a deleted part lasts only until the next files save
  and the 40 KB limit is always checked against live parts. At most 2 KB each and 40 KB
  in all (UTF-8 bytes, the same character rules as files), saved with the files. **The judge never reads it.** A
  part with a description and no code is "described, not coded": Run and Submit then judge the canvas with the HLD
  judge (§5.7) and name the parts still to code.
  So Accepted always means working code. The descriptions are what grading the written answer (§12) will read later.
- **Rows saved before the judge** have no `files`. A separate, idempotent startup update adds
  them: `updateMany({ files: { $exists: false } }, { $set: { files: { doc: null, version: 0, updatedAt: null } } })`
  (not the existing canvas migration, whose filter and pipeline are for rows from before the canvas half), and in step 2 the Mongoose schema in `backend/models/Workspace.js` gains
  `files: { doc: String (default null), version: Number (default 0), updatedAt: Date (default null) }` (the schema is
  strict, so without it Mongoose would strip every `files` write and the migration), and `files` joins `HALVES` in
  `repositories/workspaceRepo.js` (each half's `otherDefaults` gains the files defaults, and `files` gets its own entry), the
  fields read and `workspaceJson`, so a first save with version 0 matches the row.
- **Everywhere the workspace has halves, it now has three:** the `409 version_conflict` body returns all three, and
  "Start over" clears all three.
- **Signing in after coding signed out:** `POST /me/sync` stays small (its body is capped at 1 MB and files can be
  200 KB per problem), so it does **not** carry files. After the sync, the page uploads each signed-out problem's files
  one problem at a time: it reads `GET .../workspace` (which returns `files { doc, version, updatedAt }`), and if the
  server has no files it sends the local ones with `PUT .../workspace/files` and that version. If the server has files
  and they differ from the local ones, whichever is newer, it asks which to keep (showing when each was saved), as for a
  version conflict, then saves the choice with the server's version; code is never overwritten without asking. If
  they are the same, nothing is sent. `answer` and `canvas` in the sync body each carry their own `updatedAt` and are merged
  half by half (API-DESIGN §3.6), so a newer canvas on the server never hides a newer local answer.

### 9.2 Submissions

| Collection | One row per | Fields | Index |
|---|---|---|---|
| `submissions` | submission (also the judge queue, §6.1) | `userId, problem, clientId, status (queued, running, done), pending, attempt, attempts, restarts, leaseUntil, judgeVersion, language, canvas (canonical text), files (canonical text), verdict, finishedAt, passed, total (both counting **visible** tests only), hiddenPassed (all hidden tests passed, yes or no), results (compact, per visible test; for hidden tests only the first failed title, §7.2), score { maxRps, headroom, bottleneck } (in bands, §5.5), hints, ms (for us only, never returned to the reader: run time depends on what the code chose to do with hidden inputs), createdAt` | `(userId, problem, createdAt desc)` for history; unique `(userId, clientId)`; `(status, createdAt)` for the next queued row and the waiting count; `(status, leaseUntil)` for the watchdog; unique `userId` where `pending: true` (a partial index) for the one-pending rule; `(userId, verdict, problem, finishedAt, solvedWithSolution)` for the Accepted marks |

- A deploy or a runner restart needs no special handling: `queued` rows wait in the API, and `running` rows come back
  through the lease watchdog (§6.1).
- **The `phase` of a submission** (`hld` or `lld`, absent on older rows) is stored as sent and handed to the judge; the
  replay rules of `clientId` ignore it. **The HLD mark:** `GET /me/progress` gains `hldAccepted: { <slug>: <time> }` and
  `GET /me/progress/problems/:slug` gains `hldAcceptedAt` (or `null`): the `finishedAt` of the earliest submission with verdict
  `Design Accepted` or `Accepted`, read from the same index, so no migration. `accepted` / `acceptedAt` still mean code Accepted only,
  and nothing about the solved counts changes.
- **The Accepted mark is read from the submissions, not stored on the tick.** A problem is Accepted for a reader when
  they have a `done` submission with verdict Accepted; its time is that submission's `finishedAt`. `GET /me/progress`
  gains a separate map, `accepted: { <slug>: <time> }`, beside the ticks (so `problems` still holds ticks only), and
  `GET /me/progress/problems/:slug` gains `acceptedAt`; both come from one indexed query on `submissions`
  (`{ userId, verdict: "Accepted" }`, earliest per problem), and the page shows "Accepted" whenever it is there,
  whatever the tick says. So the judge's record is one write (the result), it can't be faked by a hand tick, and
  unticking never touches it: the progress row and its routes stay exactly as they are today.
- When a run finishes, the result is written with a plain update of the submission row (no upsert) that matches its
  `attempt` (§6.1). For an Accepted result the API **ticks** the problem `solved` as a convenience **before** that write
  (only if the hand-over is still current, checked with one `exists` on the `running` row and its `attempt`), so anything that
  sees `done` also sees the tick: ticking after the write left a window in which a page or test that polled until `done` read
  the progress before the tick existed (the flaky "an Accepted with no tick at all creates a solved one"). The judge is
  deterministic, so a tick made for a run whose write then loses the race is harmless (the re-run is Accepted too). It ticks only for the
  reader's **first** Accepted submission on the problem (none earlier exists) and only if the reader has no tick or an
  `attempted` one, with the guard the progress routes already use (`signedOutAfterWrite` in
  `progressController.js`: write first, then check that the user still exists, and delete the row just written if
  not; a check before the write would leave a window in which an account deletion is missed). If the API dies between
  the two writes, the result is simply missing and the lease re-runs it; if the tick write itself fails, the tick is simply missing: the Accepted mark doesn't depend on it, and nothing is re-applied later,
  and a later Accepted submission doesn't tick, so the judge never re-ticks a problem the reader unticked. "Solved" stays the reader's own word (they can untick it
  or tick a problem without the judge). Account deletion also removes the reader's queued work from the runner.
- At most 50 per reader per problem: inserting the 51st deletes, in the same request, the oldest row that is not the
  reader's earliest Accepted submission for the problem, so the Accepted mark and its files always remain.
- **Changes this needs (step 4):** `finishedAt` on submissions, the `(userId, verdict, problem, finishedAt)` index in the table above, and the two progress reads gaining
  `acceptedAt`. `backend/models/Progress.js`, `STATUSES`, `DELETE`, the stats counts and the sync merge don't change.
- Account deletion gets a line for `submissions`.

## 10. Routes

| Route | Body / returns | Notes |
|---|---|---|
| `GET /problems/:slug/judge` | `{ judge: { version, language, types, clients, functions (with share, latencyMs, hitRatio, workingSet, ttlFullSeconds), traffic, caps, externals, templates, tests: { visible: [correctness and scale tests, in full], hidden: [{ id, title }] } } }` | Public, cached (`ETag`). Everything Run needs to judge the visible tests exactly as Submit does: the browser clamps to the same caps and uses the same traffic and hit ratios |
| `PUT /me/problems/:slug/workspace/files` | Body `{ files, version }`; returns `{ files: { doc, version, updatedAt } }` | Autosave, same rules as the other halves. Body limit 512 KB (200 KB of files, doubled at worst by JSON escaping since control characters are refused (§9.1), and the rest of
the body) |
| `POST /me/problems/:slug/submissions` | Body `{ canvas, files, clientId }`; returns `202 { submission: { id, status: "queued" } }` | Signed in, `Origin` checked. 10 a minute and 100 a day per reader, counted only when a submission is inserted (§6.1, order of checks). Judged in the background, so no request waits for the queue; `503 judge_busy` when the queue is full. `clientId` (a UUID the page makes per press of Submit) is unique per reader, so a retried request returns the same submission instead of judging twice. Body limit 640 KB (a 63 KB canvas, the files as above, and the rest) |
| `GET /me/problems/:slug/submissions` | `{ submissions: [{ id, verdict, passed, total, hiddenPassed, score, phase, createdAt }] }` (`passed` and `total` count visible tests only) | Newest first, at most 50 |
| `GET /me/problems/:slug/submissions/:id` | `{ submission }` with `status` (`queued`, `running`, `done`), and when done the verdict, `phase` (`null` on rows from before it), `canvas`, `files` and the results as stored (never `ms`) | Only the reader's own. The page polls it once a second until `done` |

The workspace `GET` returns the `files` half too.

Both new write routes get their own body parser with the limit above and are added to the default parser's bypass
(`OWN_PARSER_PATH` in `backend/app.js`), as the canvas, answer and simulate routes are; under the default 100 KB
parser a reader with 150 KB of code could never save or submit.

## 11. Order of work

Each step is one issue and one PR into `claude/local-workspace`, one agent at a time, `/code-review` until clean.

1. **The runtime:** `backend/judge/core/` (the `katta` SDK, the in-memory parts, the import hook), the `judge-runner`
   supervisor and worker (§6.1), its systemd template unit and the escape tests. No routes yet.
2. **Compile, wiring and correctness**, the judge file format and validation, the verdicts, and the `files` half.
3. **Trace and scale:** profiles, the simulator per function, load, stress and failure tests.
4. **Submissions:** the routes, the collection, `solved` by the judge, account deletion. *(built; §8.7)*
5. **The two problems' judges** (`order-status-updates`, `restaurant-search`) with reference and wrong designs, and
   the calibration test. *(built; §8.8)*
6. **Frontend** (`claude/basic-frontend`): a file per part, the editor, Run in the browser, Submit, results and history.

## 12. Later

- C++ and Java (a container sandbox on the server; the SDK and tests stay the same, only the runner changes).
- A playback view: the same run shown over time, for spikes and backlogs draining.
- Cost: a price per part and a monthly budget test.
- Copy detection against a published solution (the old lab's `sameDesign`), once solutions are published.
- Grading the written answer.

## 13. Owner decisions (2026-12-16)

All four answered yes by the owner on 2026-12-16:

1. **Submit limits:** one at a time per reader, 10 a minute and 100 a day.
2. **Accepted marks the problem solved and is recorded on its own** (read from the Accepted submission), and
   hand-marked "solved" stays as the reader's own tick.
3. **Hidden tests show only the title of the first one that failed** (as Wrong Answer, whatever went wrong), and
   Submit shows scale figures in bands.
4. **Two problems first** (the existing ones) before writing more problems in this format.

Also decided the same day: a free-text description per part that the judge never reads (§9.1). A described part is
judged by the HLD judge since 2026-12-19 (§5.7).
