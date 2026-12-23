# Review guide: the backend, as of 20 December 2026

**2026-12-23 (L15): the old judge is removed.** The judge core, queue and tests this guide walks through no longer exist. The judges are `backend/judge2/` (`context/21-JUDGE-REWRITE.md`).

For reading the backend in one sitting. Every file in `backend/` that changed on 19 and 20 December starts with two or three lines saying what it does and who uses it, and every function, constant, guard and test says why it exists. Paths are under `backend/` unless they start with `docs/` or `content/`.

## 1. Order to read

**A request first.** `app.js` (what is mounted) -> `routes/me.js` (which route calls which controller) -> `controllers/submissionController.js` (checks, quotas, queues a row) -> `repositories/submissionRepo.js` (the queries) -> `models/Submission.js` -> `services/judgeQueue.js` (hands the row to a runner; the policy, its writes are in the repository) -> `services/submissionResult.js` (what may be stored) -> `judge/runner/server.js` and `judge/runner/job.js` (the runner process) -> the judge core. For the workspace: `routes/me.js` -> `controllers/workspaceController.js` -> `repositories/workspaceRepo.js` -> `models/Workspace.js`. For ticks and marks: `controllers/progressController.js` -> `services/accepted.js`.

**The judge core, in the order a submission flows** (`judge/core/`):
1. `judge.js` (`judgeDesign`: the stages in order) with `hld.js` for a design with no code.
2. `compile.js`, with `endpoints.js` and `partial.js`: checks before any test runs (JUDGE.md 5.1, 5.8).
3. Wiring: `parts.js` (the canvas read once into a layout, and the arrow rule) and the wiring half of `compile.js`.
4. Running: `submission.js` -> `scenario.js` (steps) -> `engine.js` (the supervisor) -> `world.js` (stores, caches, topics, clock), with `stores.js`, `caches.js`, `clock.js`, `expect.js`, `types.js`.
5. Scale: `scaleStage.js` -> `profiles.js` -> `scale.js` (with `simModel.js`) -> `scaleTests.js` (and `timeline.js` and `chaosTests.js` for chaos) -> `review.js`.
6. The verdict: `verdict.js`; then `services/submissionResult.js` redacts it.
7. The Python side, which the engine drives: `pyinit.js`, then `python/_krt.py` (load and run), `_kcheck.py` (the rules), `_kinfo.py` (facts), `_ksdk.py` (the `katta` SDK), `_kviews.py` (what reader code sees). `pysource.js` is generated; never read or edit it.

**The browser parts:** `try.js` ("Try an endpoint", never a verdict) and `partial.js` (a Run with endpoints not written). Both run in the browser only.

**Then the tests:** `test/judgeDesign.test.js` (the stages), `judgeEndpoints`, `judgePartial`, `judgeTry`, `judgeFolders`, `judgeFault`, `judgeHld`, `judgeEscape` (the sandbox), `judgeCalibration` and `judgeCorrectDesigns` with `test/calibration/urlShortener.js`, `submissions.test.js`, `workspaceFiles.test.js`.

## 2. What each part does

- `controllers/` (HTTP side): `submissionController.js` checks the body, enforces quotas and queues; `workspaceController.js` answers the page's JSON and ticks "attempted"; `progressController.js` reads and writes ticks, plus the Accepted marks.
- `repositories/workspaceRepo.js`: the only code that touches the `workspaces` collection; the versioned save. `repositories/submissionRepo.js`: the only code that reads or writes `submissions` for Submit and the queue (trim, list, get, claim, finish, requeue, expire); `test/submissionPaths.test.js` pins its rarer paths.
- `models/`: `Judge.js` validates a judge file; `Submission.js` is a submission and a queue row; `Workspace.js` is the three halves and their size limits.
- `services/`: `judgeQueue.js` is the queue (leases, watchdog, restarts); `accepted.js` the marks; `submissionResult.js` the redaction.
- `judge/runner/`: one judge job per request over a Unix socket; a fresh worker each time.
- `judge/core/`: pure JavaScript shared by the browser and the server. `constants.js` holds every number that decides a verdict.
- `scripts/hld-profiles.js`: writes the reference solution's costs into each judge file (for the design-only judge).
- `test/endpointKit.js`, `hldKit.js`: helpers shared by several test files.

## 3. Where to look most carefully

1. **The sandbox** (`judge/core/python/`). `_kcheck.py` is the static rules on the ast; `_kviews.py` gives reader code views, never the real modules, and `guard` refuses writes to shared objects; `_krt.py` counts lines and loads files. The **import rule of folders** (a part may be a folder; one dot means "this folder", nothing else) lives in `_kcheck.py` (`_relative`), `_kviews.py` (`_relative_import`) and `_krt.py` (`_load_helper`); read the three together. Pinned by `test/judgeEscape.test.js` and `judgeFolders.test.js`.
2. **Faults inside a request** (`world.js`, `engine.js`, `scenario.js`). A scripted failure belongs to one scenario, is counted per part and reaches the reader's own `except`. Check where it is armed (`scenario.js`, the `fail` fault step), consumed (`engine.js`, `failIfScripted` on a store or cache call) and kept and cleared (`world.js`, `failures`). Pinned by `test/judgeFault.test.js`.
3. **The url-shortener judge file and its calibration.** `content/judges/url-shortener.json` (tests, caps, `_why`) against `test/calibration/urlShortener.js`: the reference must be Accepted, each correct design in `CORRECT` too, and each wrong design must get exactly its verdict and test. Run `judgeCalibration` and `judgeCorrectDesigns`; a cap that is too tight or too loose shows up there.
4. **The workspace save** (`repositories/workspaceRepo.js`, `saveHalf`). One atomic write checks the version and bumps it; a first save is an upsert; a lost insert race (duplicate key 11000) is retried once without upsert, so it becomes a 409 or a normal save, never a second row. Pinned by `test/workspaceFiles.test.js`.

## 4. What changed on 19 and 20 December

| PR | Change | Read |
|---|---|---|
| #101 | The caller names the phase (`hld` or `lld`); HLD mark in the progress reads | `judge/core/judge.js`, `hld.js`, `services/accepted.js`, `controllers/progressController.js`, `judgeDesign.test.js` |
| #102 | FastAPI-style endpoints (`app.get`, `app.post`, `HTTPException`) | `judge/core/endpoints.js`, `compile.js`, `python/_kinfo.py`, `_ksdk.py`, `models/Judge.js`, `judgeEndpoints.test.js` |
| #103 | Partial Runs (Incomplete) and `tryEndpoints` | `judge/core/partial.js`, `try.js`, `verdict.js`, `judgePartial.test.js`, `judgeTry.test.js` |
| #104 | A part may be a folder, helpers imported by one dot | `python/_kcheck.py`, `_krt.py`, `_kviews.py`, `parts.js`, `models/Workspace.js`, `judgeFolders.test.js` |
| #105 | URL shortener: endpoints in the statement, new rules, correct and wrong designs | `content/judges/url-shortener.json`, `test/calibration/urlShortener.js`, `judgeCorrectDesigns.test.js` |
| #106 | Faults inside a request (database error, timeout); import refusals name the call | `world.js`, `engine.js`, `scenario.js`, `python/_ksdk.py`, `_kcheck.py` (`import_refusal`), `judgeFault.test.js` |
| #107 | Cleanup 1: the scale test kinds in one table | `judge/core/scaleTests.js` (`KINDS`), `judgeScaleUnits.test.js`, `docs/BACKEND-PLAN.md` |
| #108 | Cleanup 2: workspace repository, one save handler | `repositories/workspaceRepo.js`, `controllers/workspaceController.js` |
| branch `claude/b2-submission-repo` | Cleanup 3: submission repository | `repositories/submissionRepo.js`, `controllers/submissionController.js`, `services/judgeQueue.js`, `test/submissionPaths.test.js` |

The comment pass that this guide came with changed comments only; `git diff` against the base shows no code line.

## 5. Running the tests

```
cd backend
npm test                       # every test file, once
node --test test/judgeFolders.test.js test/judgeFault.test.js   # a narrow run
npm run build:judge            # after editing python/*.py: regenerates judge/core/pysource.js
```

The tests start an in-memory MongoDB. If its download is blocked, point `MONGOMS_SYSTEM_BINARY` at a local `mongod` binary: `MONGOMS_SYSTEM_BINARY=/path/to/mongod npm test`.

Four tests depend on timing and can fail on a loaded machine: "the submission budget" and "a caller that disconnects" in `test/judgeRunner.test.js`, `a full canvas validates quickly` in `test/canvas.test.js` and `a full canvas (200 parts, 400 arrows) runs quickly` in `test/simulator.test.js`. Re-run the file alone before reading a failure as a bug.
