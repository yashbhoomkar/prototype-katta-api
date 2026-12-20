import sys; sys.path.insert(0,'..')
from ins import apply
I=lambda s:'Intent: '+s
apply({
'test/judgeFault.test.js':[
 ("const ORDERS_DB","a minimal store and cache for the fault tests; only their names and kinds matter, the faults are injected by the engine"),
 ("const PARTS","the parts every test shares: one service and the parts a fault can name"),
 ("test('an error fault raises Unavailable",I("JUDGE.md 5.3.1: a fault must reach the reader's own `except` as the two exceptions of the SDK (a failure at once, or a timeout), so a retry or a fallback is really run; both are KattaErrors, so a broad `except KattaError` still catches them.")),
 ("test('the step result names the call that failed",I("the reader must see which call the fault hit; a timeout also costs time in the request, and an error does not, as in a real outage.")),
 ("test('calls counts the next N calls",I("`calls` says how many calls to the part fail (default 1), so a test can ask for a retry that needs two tries.")),
 ("test('faults are counted per part",I("a fault belongs to the part it names, so a call to another part must not use it up.")),
 ("test('$cache and $store mean the first cache",I("a test cannot know which cache a design uses, so `$cache` and `$store` mean the first one a call reaches, found when the call happens.")),
 ("test('a fault is gone when the scenario ends",I("a scripted failure belongs to one scenario, so the next one starts clean (the world is built anew per scenario).")),
 ("test('a call that is not handled ends the request",I("a design that does not handle the failure must fail that request, with the fault shown on the step, so the reader sees what they forgot.")),
 ("test('a design that handles the failure and reads the store",I("the point of the fault: a design with a fallback to the store must pass, so correct designs are not punished for the failure being tested.")),
 ("test('an expected error may be an uncaught exception",I("`{ error: \"$any\" }` may accept an exception the design did not handle only right after a call that was made to fail; otherwise it would hide the reader's own bugs.")),
 ("test('a wrong answer after a failure says which part failed",I("a wrong value after a failure is explained by the failure, so the message starts with which part failed and how, in plain words.")),
 ("test('a fault that names no store or cache",I("a fault the harness cannot apply is a mistake in the judge file, not in the reader's design, so it is a harness error and never a pass or a Wrong Answer.")),
 ("test('a run that was made to fail is left out of the profile",I("JUDGE.md 5.4: the profile is what a function costs when things work, so a run that a fault changed must not be counted in it.")),
],
'test/judgeHld.test.js':[
 ("test(`${judge.slug}: the reference canvas with no code",I("the reference design, drawn but not coded, must pass the HLD judge in both modes: a problem whose own solution fails it would be unsolvable on the design half.")),
 ("test('a server that reaches no database",I("JUDGE.md 5.7: a function with no database behind it cannot be charged for its data work, so it is a Design Error that names the function and the server.")),
 ("test('a function whose client is not on the canvas",I("JUDGE.md 5.7: a function nobody can call, or whose server nobody reaches, has no traffic to judge, so it is a Design Error and not a pass.")),
 ("test('an HLD verdict is never Accepted",I("JUDGE.md 5.7: a design with no code passes as Design Accepted and never Accepted, so it can't mark a problem solved; a coded reference is still Accepted, so the two judges stay apart.")),
 ("test('the judge file refuses an HLD profile",I("the HLD judge multiplies traffic by the profile's numbers, so the judge file validator must refuse anything that is not a number of a known kind.")),
 ("const paste","the paste-bin judge, which most design-mistake tests below edit"),
],
'test/judgeFile.test.js':[
 ("test('a bad judge file is refused,",I("a mistake in a judge file must stop the server at load (JUDGE.md 8), and every error must start with the file and name the field, so the content author finds it at once.")),
],
'test/submissions.test.js':[
 ("test('the per-day limit holds beyond the minute window",I("JUDGE.md 13: the day's limit is separate from the minute's, so a reader who waits out the minute still gets a 429 once the day's quota is used.")),
 ("test('an Accepted with no tick at all creates a solved one",I("JUDGE.md 9.2: an Accepted is the convenience tick of a first solve, so a reader with no tick at all gets one.")),
],
})
