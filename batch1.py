import sys; sys.path.insert(0,'..')
from ins import apply
apply({
'controllers/submissionController.js':[
 ('const OBJECT_ID','a submission id in the URL must look like a Mongo ObjectId, so a bad one is a 404 and never reaches the database as a CastError (a 500)'),
 ('const MINUTE_MS','the two quota windows of JUDGE.md 13, in milliseconds for createQuota'),
],
'controllers/workspaceController.js':[
 ('const canvasJson','the canvas half is spliced the same way: the stored text goes in as is, and the files half reuses this function'),
 ('const sendJson','the body is already JSON text, so it is sent as is with the JSON type; res.json would stringify it a second time'),
 ('const putAnswer','the answer is plain text with its own length limit, so it skips putDocument\'s validators; the version check and the save are the same'),
],
'judge/core/compile.js':[
 ('const KIND_WORD','how a wiring error names what a call needed and what it wrote, so the message reads like the reader\'s own code'),
],
'judge/core/endpoints.js':[
 ('const signature','a contract function as the judge file declares it, for the error that says what is missing or different'),
 ('const http = functions.filter','only functions the judge file gives a route are endpoints; the rest stay plain functions'),
],
'judge/core/engine.js':[
 ('const CACHE_OPS','the operations a cache has; any other op is counted as invalid and refused to the reader'),
 ('const reply','every answer to Python is one JSON text, so the worker has one format to parse'),
 ('class Engine','one Engine per run of scenarios (built by submission.js for a judge job and by try.js for a Try session); it owns the world, the stack and the counts'),
],
'judge/core/hld.js':[
 ('const nameOf','how a part is called in a message: the label the reader gave it, else its id'),
 ('const num','a profile figure counts only when it is a positive number, so a missing or bad figure means "none" and never NaN in the scale model'),
 ('const addEvent','events are merged by (part, kind, target, behind), so the scale model gets one row per kind of work and not one per call'),
 ('const stems = (role)','the file stems of the parts of one role that the server reaches (through proxies only), each once'),
 ('const has = (test)','does any part this function can reach look like what the profile says it does? one fit point per kind of work'),
],
'judge/core/judge.js':[
 ('const afterCompile','runs once the compile stage has produced its facts: stops the run on an error that still counts, and records which endpoints and tests a partial run skips (JUDGE.md 5.8)'),
],
'judge/core/partial.js':[
 ('const add = (stem)','each used part is queued once; the queue is then walked along the arrows, so only parts the written code can really reach count as used'),
 ('const FILE_WIRING','the codes of wiring errors read from one file\'s calls; like FILE_SHAPE, they only count when the file is used'),
 ('const names = (judge.functions','the endpoints still to write, named the way the reader sees them'),
],
'judge/core/parts.js':[
 ('const firstOf','the node first in order of a stem\'s nodes: parts sharing a file answer with the first one, so the choice is the same everywhere'),
 ('const targetsOf','the nodes a call to `name` with this op may reach, or null when the name is not a part of the right kind'),
],
'judge/core/profiles.js':[
 ('const cacheFact','one record per cache, made the first time a trace mentions it'),
 ('const cacheFactors','the factors of one cache, memoised: every function that goes through the cache needs them'),
],
'judge/core/review.js':[
 ('const note =','one hint per (kind, service, function), and none when the hidden tests ran it, because the hint speaks only for the visible ones'),
],
'judge/core/scaleStage.js':[
 ('const coldModel','the model with some caches cold, memoised by which caches, because several failure tests ask for the same one'),
],
'judge/core/scaleTests.js':[
 ('const round','rounds a figure shown to the reader, so a message never prints 1.2000000000000002'),
 ('const ok = (m)','one pass of the stress search at multiplier m: does the design hold, and which part breaks first if not'),
 ('const fmtRps','requests a second with thousands separators, the same in every locale'),
 ('const runFailure','the failure test: the design with a part (or a zone) removed must still hold the traffic of the test'),
 ('const kindOf','looks the kind up with hasOwn, so an unknown or odd name falls to the load verdict instead of finding something on Object.prototype'),
 ('const titleOf','a message names a test by its title, or its id when it has none'),
],
'judge/core/scenario.js':[
 ('const lookup','resolves a `$name.path` reference to a value remembered earlier in the scenario; an unknown name is a bug in the test, so it throws'),
 ('const userErrorNote','what is recorded of an expected failure of a call, so a later step can still see its code and message'),
 ('class ScenarioRunner','runs the steps of one scenario against an engine and returns what happened as data; the verdict is built elsewhere'),
],
'judge/core/try.js':[
 ('const KINDS','the kinds of step a session may have; a step with none of them is refused'),
 ('const FAULTS','the faults a Try session may inject (a smaller set than a test\'s)'),
 ('const nameOfParam','the parameter name of a "name: type" text, to match the form\'s fields with the function\'s parameters'),
],
'judge/core/verdict.js':[
 ('const TIMEOUT_MESSAGE','one fixed message for a time-limit stop, so the reader\'s own code can never change what is shown'),
 ('const where =','the place a failure is shown at, or nothing when the traceback has no frame'),
 ('const frames =','the traceback frames of the failing call, to find where in the part\'s own files the call was made'),
 ('const passedVisible','a visible test passes when it completed and broke no wiring rule'),
 ('const out =','the shape every verdict of the run stage shares, so each branch below only says what differs'),
],
'judge/core/world.js':[
 ('class World','everything a scenario can change (stores, caches, topics, clock, ids) in one object, so a new World is a full reset'),
],
'judge/runner/job.js':[
 ('const onAbort','the API gave up (the reader\'s account was deleted or the call was cancelled), so the worker is stopped and the slot is free at once'),
],
})
