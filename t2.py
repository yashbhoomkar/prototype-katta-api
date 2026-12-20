import sys; sys.path.insert(0,'..')
from ins import apply
I=lambda s:'Intent: '+s
apply({'test/judgeEscape.test.js':[
 ("const attempt","one helper turns the three ways a route can end (refused at compile, refused at load, or the error of the step) into one record the tests read"),
 ("const blocked","a route is blocked when it did not simply work; any refusal, at any stage, counts"),
 ("test(`escape route does not work:",I("each known route of JUDGE.md 6.1 must end in a refusal, because one that works would give reader code the host, the harness or the hidden tests.")),
 ("test('the harness names are not visible",I("reader code must not find the bridge or the harness modules by name, in builtins or in the module views; a visible name is a way to the supervisor.")),
 ("test(`state on a shared object does not survive:",I("JUDGE.md 5.1: no state may be shared between copies or kept across a restart; each of these writes to a shared library object, and either the write is refused or the other copy sees nothing.")),
 ("test(`SDK objects hold no reachable state:",I("SDK objects are shared by every copy of a service, so none may expose or accept state; every one of these routes must be an AttributeError.")),
 ("test('a restart drops the SDK\\'s cached store proxies",I("a restart must clear everything a service copy remembered, so the proxy that db() caches is dropped and the store is opened again by the restarted copies.")),
 ("test('what a reader owns stays writable",I("the guard on shared objects must not break ordinary code: a reader's own classes, functions, instances and exceptions stay writable, and so do their subclasses of library classes.")),
 ("test('a library exception still matches",I("guarding library classes must not change how `except` matches them, or a reader's own error handling would break.")),
 ("test('typing and re caches are emptied",I("typing and re keep caches keyed by equality, so without a clear at restart an object that compares equal could bring back a value an earlier copy left there.")),
 ("test('modules that build code from names",I("namedtuple, dataclass and make_dataclass build code from the names they get, so they must refuse anything that is not an identifier; otherwise the name is a way to run code.")),
 ("test('a caller field in a message is ignored",I("JUDGE.md 6.1: the engine attributes every message to the part it started, so Python cannot claim to be another part and get its arrows or counts.")),
 ("test('a \"returned\" with nothing to return to",I("a \"returned\" message only answers a call the supervisor started, so one with nothing waiting is a forged or broken message and ends the scenario.")),
 ("test('a \"returned\" for a call the supervisor did not start",I("a frame that is running but not waiting for a return was not started with \"run\", so a \"returned\" for it must be refused and cannot feed a made-up value into the design.")),
 ("test('messages that are not the protocol end the scenario",I("the worker is reader code, so any message outside the protocol (a verdict, an unknown op, a prototype name, garbage) ends the scenario and never reaches an op handler.")),
 ("test('once the protocol is broken every later message",I("after the first broken message the engine answers only the abort, so reader code cannot go on asking while the scenario is being ended.")),
 ("test('a message when no step is running",I("messages are only valid inside a step, so one that arrives with none running is a broken protocol, not a request to answer.")),
 ("test('an SDK argument that is not what the op needs",I("arguments come from reader code, so a wrong one must come back to the caller as an error and never crash the supervisor, which the other tests depend on.")),
 ("test('hidden test data never reaches the worker",I("JUDGE.md 7.2: hidden inputs and expected values are held by the supervisor only; the messages in both directions are recorded to prove that only calls and their arguments cross.")),
 ("test('the submodules the list allows still import",I("the import hook must keep allowing the submodules on its list in every spelling, and each must still arrive as a read-only view and not as the real module.")),
 ("test('dataclass(eq=True) and dataclass(None, eq=True) still work",I("the guard added for library classes must not refuse the same calls on a reader's own class, which is ordinary use of dataclasses.")),
]})
