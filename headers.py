import re,sys
H={}
H['controllers/progressController.js']="""// controller: the signed-in reader's ticks on articles and problems, plus the judge's Accepted marks beside them (JUDGE.md 9.2).
// Used by routes/me.js (GET and PUT /v1/me/progress...); the marks are read through services/accepted.js."""
H['controllers/submissionController.js']="""// controller: the signed-in reader's submissions of one problem (JUDGE.md 6.1, 9.2, 10): checks the body, enforces the quotas, queues the row, reads results back.
// Used by routes/me.js (POST and GET /v1/me/problems/:slug/submissions); the queue itself is services/judgeQueue.js."""
H['judge/core/compile.js']="""// The compile and wiring checks (JUDGE.md 5.1, 5.2) that run before any test: which parts need code, what each file must define, which calls the arrows allow.
// Pure functions of the canvas and the facts Python read, so the browser and the server run the same checks. Used by judge.js, partial.js and try.js."""
H['judge/core/constants.js']="""// Every number that decides a verdict (limits, caps, bands), in one place, so the browser and the server builds of the core (JUDGE.md 6) cannot disagree.
// Required by nearly every file in judge/core, by judge/runner and by services/judgeQueue.js."""
H['judge/core/endpoints.js']="""// Which function serves which contract function when a problem's functions are written as FastAPI-style routes (JUDGE.md 3.1, 5.1).
// Decided once here so the static checks (compile.js, partial.js) and the run agree; pure functions of the canvas layout, python/_kinfo.py's facts and the judge file."""
H['judge/core/engine.js']="""// The supervisor side of the judge (JUDGE.md 6.1): it owns the world, the call stack, the counts and every check, and answers each message the worker's Python sends.
// Plain JavaScript with no Node-only APIs: in the browser it runs in the same Web Worker as Pyodide (JUDGE.md 6.2), on the server in the judge-runner's main thread."""
H['judge/core/hld.js']="""// The HLD judge (JUDGE.md 5.7): a verdict on a design that has no code yet, using the problem's own `hld` profile (written by scripts/hld-profiles.js) as each function's load.
// Runs the same scale stage as the code judge (scaleStage.js). Used by judge.js; pure functions, shared by the browser and the server."""
H['judge/core/index.js']="""// The one door into judge/core for the frontend, which copies this folder (JUDGE.md 6); it only re-exports.
// The backend requires the files directly."""
H['judge/core/judge.js']="""// judgeDesign: Run and Submit are the same code (JUDGE.md 5): it takes the judge file, the canvas, the files and a mode, runs compile, wiring, correctness and scale in order and returns the verdict.
// Used by judge/runner/job.js (Submit) and by the browser (Run); the Python host is passed in because it is the one thing that differs."""
H['judge/core/partial.js']="""// Partial runs (JUDGE.md 5.8): which endpoints are not written yet, which parts the written code uses, which errors still stop the run and which tests can run.
// Answered once here for both callers, judge.js (Run) and try.js (Try an endpoint); pure functions, no Python."""
H['judge/core/parts.js']="""// Reads the canvas once into a "layout" and answers three questions from it: which file a part has (JUDGE.md 3), which parts need one (5.1), which calls an arrow allows (5.2).
// compile.js, the static wiring check and the engine's runtime check (options.allow) share it, so they cannot disagree. No Node-only APIs."""
H['judge/core/profiles.js']="""// Profiles (JUDGE.md 5.4): turns the correctness traces into the load each function puts on every part per call, and applies a cache's own settings to the hit ratio.
// Computed once per submission by scaleStage.js; pure functions, shared by the browser and the server."""
H['judge/core/review.js']="""// The review hints every result shows (JUDGE.md 5.6): a scan, a call nobody waits for, a cache nobody reads. They never change the verdict.
// Read from the visible scenarios' traces only, so a hint cannot leak a hidden input (5.4, 5.5). Used by scaleStage.js."""
H['judge/core/scaleStage.js']="""// Wires step 3 in the order JUDGE.md 5.4 to 5.6 fix: profiles, the scale model, the load, stress and failure tests, the review hints.
// One place for it so judge.js (code judge) and hld.js (design judge) cannot do it two ways; pure functions of the scenario results."""
H['judge/core/scaleTests.js']="""// The three scale tests (load, stress, failure; JUDGE.md 5.5, 8.3): turns a pass of the scale model into "Doesn't Scale" or "Not Fault Tolerant" with a message naming the function, part and number.
// Also fixes how much a Submit may show (bands, because profiles include hidden scenarios). Used by scaleStage.js; busyBand and bandOf are also used by the unit tests."""
H['judge/core/scenario.js']="""// The scenario runner (JUDGE.md 5.3.1): runs a test's steps (call, deliver, advance, fault, expect...) and returns what happened as data.
// Also checks the `expect` steps and the declared return types. Used by submission.js (Run and Submit) and try.js; turning results into a verdict is verdict.js."""
H['judge/core/try.js']="""// "Try an endpoint" (JUDGE.md 5.9): replays a session of requests, clock moves and faults in a fresh world and says what each did. Never a verdict.
// Runs in the browser only (the page sends every step each time, so it is stateless); it compiles through partial.js and reuses scenario.js's fault and call code."""
H['judge/core/verdict.js']="""// Turns the stage results into one verdict: the stage order of JUDGE.md 7.1, and 7.2's rule that a hidden test shows only its title as one combined outcome.
// Used by judge.js; pure functions, shared by the browser and the server."""
H['judge/core/world.js']="""// The fresh world of one scenario (JUDGE.md 5.3): empty stores, caches and topics, the clock at its start, the id seed reset.
// Built anew per scenario, so there is nothing to reset and nothing to forget. Created by engine.js."""
H['judge/runner/job.js']="""// One judge job on the runner (JUDGE.md 5.3, 6.1): take a fresh worker, race the 30 s backstop, judge, and always throw the worker away.
// Used by judge/runner/server.js for each request from the API."""
H['models/Judge.js']="""// The problem's judge file format (JUDGE.md 8) and a plain validator for it (no database, no Mongoose).
// Used at startup by services/judgeStore.js and by the tests, so a bad content/judges/*.json stops the server before it serves."""
H['models/Submission.js']="""// One Submit of a reader's design (JUDGE.md 9.2). The collection is also the judge queue (JUDGE.md 6.1): a row is `queued`, then `running`, then `done`.
// Used by controllers/submissionController.js, services/judgeQueue.js and services/accepted.js."""
H['models/Workspace.js']="""// One reader's work on one problem (the written answer, the canvas and the files), saved by autosave, and the limits on each half.
// Used by repositories/workspaceRepo.js and controllers/workspaceController.js; the limits are shared with models/Judge.js and the validators."""
H['repositories/workspaceRepo.js']="""// repository: every read and write of the `workspaces` collection (one row per reader and problem, three halves: answer, canvas, files).
// Used by controllers/workspaceController.js, which keeps the HTTP side; the versioned save is here."""
H['scripts/hld-profiles.js']="""// Writes each problem's HLD profiles into its judge file (JUDGE.md 5.7): what the reference solution does per call and per consumed message.
// Run by hand (`node scripts/hld-profiles.js`, `--check` in CI via test/judgeHld.test.js); stored because the browser's Run needs them and running Python at every start is slow."""
H['services/accepted.js']="""// service: the Accepted marks and the judge's convenience tick (JUDGE.md 9.2, 13). Accepted is read from the submissions, never stored on the reader's tick.
// Used by controllers/progressController.js (the marks on the progress reads) and services/judgeQueue.js (the tick when a result is written)."""
H['services/judgeQueue.js']="""// service: the judge queue (JUDGE.md 6.1). The queue is the `submissions` rows, not memory: it hands rows to idle runner instances, writes their results,
// and puts a row back when a runner fails, so a deploy or a crash loses nothing. Created by server.js and used by controllers/submissionController.js."""
H['services/submissionResult.js']="""// service: turns what a judge run returned into what is stored and shown (JUDGE.md 7.2, 9.2), from an allowlist so a hidden-test leak cannot last in the row.
// Pure functions, no database. Used by services/judgeQueue.js when it writes a result."""
H['test/calibration/urlShortener.js']="""// Calibration designs for content/judges/url-shortener.json (JUDGE.md 8.4): the reference design, the starting design, correct alternatives and wrong designs.
// Used by judgeCalibration, judgeCorrectDesigns, judgeFolders and endpointKit; the wrong designs are test code, never served."""
H['test/canvas.test.js']="""// tests: the canvas validator (models/Canvas.js), a plain function with no database: one valid document, then one failing case per rule."""
H['test/endpointKit.js']="""// Shared by the endpoint tests (judgeEndpoints, judgePartial, judgeTry): the url-shortener judge file and its reference solution written as a small server.
// One file so the three tests judge the same design and the rewritten reference cannot drift between them."""
H['test/hldKit.js']="""// The reference solution's HLD profiles (JUDGE.md 5.7), shared by scripts/hld-profiles.js (writes them) and test/judgeHld.test.js (checks them).
// One helper for both, so the stored numbers and the expected numbers come from the same run."""
H['test/judgeCalibration.test.js']="""// Calibration of the real judge files (JUDGE.md 8.4): content/judges/*.json judged against the reference, the starting design and wrong designs, each with the verdict and test it must get.
// Why: a cap too tight rejects a good design, one too loose accepts a bad one, so CI keeps every design's verdict true when a judge file, a cap or the judge changes."""
H['test/judgeCorrectDesigns.test.js']="""// Correct designs that differ from the reference (JUDGE.md 8.4): every one a problem lists in CORRECT must be Accepted.
// Why: the judge must not force one answer; this catches tests or caps that quietly accept only the reference's way (random codes, a cache-aside cache, one kind of server)."""
H['test/judgeDesign.test.js']="""// Tests of the judge's step 2 (JUDGE.md 5.1 to 5.3, 7.1, 7.2): compile, wiring, correctness and the verdict built from them.
// They run real Python because the facts about each file are read from the same ast the checker walks; each test runs a whole design through judgeDesign."""
H['test/judgeEndpoints.test.js']="""// Tests of a judge file's endpoints (JUDGE.md 3.1, 5.1, 5.3.1, 8.1): functions written as a small FastAPI-like server, where the routes are the contract.
// They run real Python because which function serves a route is read from the ast, and the run must call what the static checks accepted."""
H['test/judgeEscape.test.js']="""// CI escape tests of JUDGE.md 6.1: every known route past the restricted Python is tried, and none may reach the host, the hidden tests, the verdict, or state that survives a restart.
// Why: the sandbox is the operating system, but the restricted Python keeps reader code from the bridge and the line counter; each route found is pinned here."""
H['test/judgeFault.test.js']="""// Tests of the `fail` fault (JUDGE.md 5.3.1): a store or a cache that raises inside the reader's own code, while a request runs.
// They run real Python because the point is that the exception reaches the reader's `except`, so a retry or fallback really runs."""
H['test/judgeFile.test.js']="""// tests: the judge file format (JUDGE.md 8), loading judge files at startup, and GET /problems/:slug/judge."""
H['test/judgeFolders.test.js']="""// Tests of a part written as a folder (JUDGE.md 3.4): `link_server/routes.py` is the part link_server, its other files are helpers, one folder is one machine.
// They run real Python because the import rule is part of the sandbox and which file a name means is decided by the canvas and Python together."""
H['test/judgeHld.test.js']="""// The HLD judge (JUDGE.md 5.7): a design with no code, judged on its canvas alone with the problem's own profiles.
// Why: the verdict is only worth showing if the reference passes it, the canvas mistakes the code judge catches on scale are caught here too, and the stored profiles are the reference's own."""
H['test/judgePartial.test.js']="""// Tests of partial runs (JUDGE.md 5.8): a Run of an lld judge still runs the tests of the endpoints that are written, and says which are not.
// They run real Python because whether a body is empty is read from the ast, and which tests can run depends on it."""
H['test/judgeScaleUnits.test.js']="""// Tests of the pieces of the scale stage on their own (JUDGE.md 5.4 to 5.6): profiles from a trace, the hit ratio, review hints, the shared model, routing of a pass, bands.
// No Python: a trace is plain data, so each rule is pinned with a hand-written trace; the end-to-end verdicts are in judgeScale.test.js."""
H['test/judgeTry.test.js']="""// Tests of "Try an endpoint" (JUDGE.md 5.9): a session of requests, clock moves and faults replayed in a fresh world, shown to the reader and never a verdict.
// They run real Python because what a request does is only known by running the reader's code in the engine Run uses."""
H['test/submissions.test.js']="""// tests: Submit (JUDGE.md 6.1, 9.2, 10, 13): the routes, the judge queue, redaction of hidden tests, Accepted marking a problem solved, and account deletion.
// Most use a fake runner because the queue's rules are about what happens around a runner and a fake can fail, hang and lie on cue; the last use the real runner and worker."""
H['test/workspaceFiles.test.js']="""// tests: PUT /v1/me/problems/:slug/workspace/files (the files half, JUDGE.md 9.1), the three-half workspace, and the files-half migration."""
H['controllers/workspaceController.js']="""// controller: the signed-in reader's workspace (the written answer, the canvas and the files) for one problem.
// Checks the request, answers in the page's JSON shape and ticks the problem attempted; the database side is repositories/workspaceRepo.js. Used by routes/me.js."""
for f,h in H.items():
    L=open(f).read().split('\n')
    i=0
    if L[0]=="'use strict'": i=1
    j=i
    while j<len(L) and L[j].startswith('//') and L[j].strip()!='//': j+=1
    if j==i: print('NOHDR',f); continue
    L[i:j]=h.split('\n')
    open(f,'w').write('\n'.join(L))
