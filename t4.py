import sys; sys.path.insert(0,'..')
from ins import apply
apply({
'test/calibration/urlShortener.js':[
 ("const SLUG","the problem these designs belong to; it also names the reference in content/solutions"),
 ("const node","one canvas node with the fields the validator needs, so a wrong design states only what it changes"),
 ("const canvas = ","a fresh copy every time, so a wrong design that edits its canvas cannot change another's"),
 ("const SOURCES","the reference's files by name, which the wrong and correct designs edit as text"),
 ("const SCHEMA","the reference's store file, for designs that change the code around it and not the tables"),
 ("const CACHE_ONLY_LINKS","(a wrong design) creates links in the cache only and never writes the database, so a restart loses them"),
 ("const SERVER_ROUTES","(c) the one server's routes file; the helper files it imports are SERVER_CODES and the other files named in CORRECT"),
],
'test/canvas.test.js':[
 ("const check =","every case goes through the real validator with the real components, so a rule is tested the way the route uses it"),
],
'test/endpointKit.js':[
 ("const judgeFile","a fresh copy of the real url-shortener judge file, so a test that edits it cannot change another's"),
 ("const REDIRECT","the reference's two service files as functions; the server forms below are made from them"),
 ("const LINKS_NO_CACHE","the two server forms without the cache"),
],
'test/hldKit.js':[
 ("const KINDS","the kinds of work a profile counts (the same list models/Judge.js checks), in the order the file is written"),
],
'test/judgeCalibration.test.js':[
 ("const failedId","the id of the test that decided a verdict, or undefined when none did, to compare with the one a wrong design must fail"),
],
'test/judgeEndpoints.test.js':[
 ("const ofCode","the errors of one code, so a test reads the message or place of the rule it is about"),
 ("const CALLEE","a callee written as a route, for the tests of one service calling another"),
],
'test/judgeFolders.test.js':[
 ("const judgeFile","a fresh copy of the real url-shortener judge file, so a test that edits it cannot change another's"),
 ("const FLAT_TO_FOLDER","where each of the reference's four files goes when its part becomes a folder"),
 ("const node =","the canvas node with this id"),
 ("const EXPIRY","a helper file of the redirect part: the expiry rule, moved out of routes.py"),
 ("const withHelpers","the whole design with its helper files, which most design tests start from"),
 ("const run =","one design through the same function Submit uses"),
 ("const codes =","the error codes of a result, to assert which rules fired"),
 ("const ofCode =","the errors of one code"),
 ("const PARTS","one service whose file is a folder entry, which the sandbox tests put helper files next to"),
 ("const COUNTER","a helper that keeps state in a module variable, to show whether two copies share it"),
 ("const UTIL","a helper the escape routes below import from, with names a reader must not reach"),
],
'test/judgeHld.test.js':[
 ("const DIR","the real judge files: these tests judge every problem that has one"),
 ("const NO_CODE","a files document with nothing in it: the design has no code"),
],
'test/judgePartial.test.js':[
 ("const states","each endpoint as 'state passed/total', one string to compare"),
 ("const skippedIds","the tests a partial run left out, sorted so the order of the file does not matter"),
],
'test/judgeScaleUnits.test.js':[
 ("const run =","a profiled run as the engine records it"),
 ("const ev =","a trace event; the function is `f` unless a test says otherwise"),
 ("const scenario =","a scenario result as scaleStage reads it: its runs, its trace and what the reader's files declared"),
 ("const rawsReading","raw profiles of functions that read the cache `c` once and miss once"),
 ("const facts =","what the traces say about the cache `c`: gets, sets and the shortest TTL it was set with"),
],
'test/judgeTry.test.js':[
 ("const create =","a create_link request with working arguments; `extra` replaces one of them"),
 ("const open =","an open_link request for a code"),
],
'test/submissions.test.js':[
 ("const SLUG","the problem the tests submit to; its judge is the fixture of ./fixtures/ordersDesign"),
 ("const OTHER","a second problem with a judge, for the tests about one reader's rows across problems"),
 ("const tickOf","the reader's tick on a problem as stored, or null"),
 ("const submitAndFinish","Submit once and wait for the row to end, as the page's polling does"),
 ("const problemTotals","the problem's counters (JUDGE.md 9.2), or null before any submission ended"),
 ("const activityDay","the reader's activity as the page reads it"),
 ("const profile =","the reader's profile stats as the page reads them"),
],
'test/workspaceFiles.test.js':[
 ("const serve","one app over the test database, with the routes this file tests"),
 ("const SLUG","a problem that exists in the loaded content, because the workspace routes refuse unknown ones"),
 ("const route","the URL of one half (or of the whole workspace) of a problem"),
 ("const rowOf","the one stored workspace row, for tests that look at what is really in the database"),
 ("const canvas = ","a canvas with one part, small and valid, so a test can change one field of it"),
],
})
