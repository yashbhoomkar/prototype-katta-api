# Backend plan: cleaner code, small PRs

Goal: easier to read, no change in behaviour, answers, verdicts or messages; the sandbox checks stay as they are. A pattern goes in only where it removes
real duplication or a long branch. Found by reading the files below; "guard" is the test that fails if behaviour moves.

## What I looked at and left alone
- `judge/core/judge.js`, `verdict.js`: they do not branch on the kind of test. `judge.js` is one run in order (compile, wiring, correctness, then `runScaleStage`); the stages are chained in this one place, so a pipeline object would add a layer and remove nothing.
- Part kinds: `parts.js` holds the kind tables (`ENGINE_KIND`, file kinds), `compile.js` has one `switch` on kind and `hld.js` asks for kinds by name. No two files repeat the same `switch`, so no registry.
- `routes/*.js`: routing only. `progressController.js`, `problemController.js`: one job each (HTTP in, one model, JSON out).
- Test factories: not checked in depth, left out until a PR needs one.

## Files that mix jobs
- `controllers/workspaceController.js`: HTTP checks and status codes; the atomic versioned write (`saveHalf`: filter on version, upsert for version 0, retry after a lost insert race); marking the problem attempted; the text-spliced JSON shape of a row. Two handlers (`putCanvas`, `putFiles`) are the same code with a different validator.
- `controllers/submissionController.js`: HTTP checks; quotas; the history trim (`trim`: three queries and a delete); the solution-match cache; the response built from stored JSON text.
- `services/judgeQueue.js`: hand-over to runners; every Mongo write of a row's life (`claim`, `finish`, `fail`, `requeueUncounted`, `recover`, `sweep`); the watchdog timers.
- `judge/core/scaleTests.js`: the maths of each scale test, plus the dispatch in `runScaleTests` (two chained ternaries on `t.kind`, a verdict rule on `t.kind`, an order rule built from three filters).
- `models/Judge.js` (618 lines), `services/simulator.js` (545): large, but each is one subject; not touched here.

## The PRs, smallest risk first
1. **Scale test kinds in one table** (`claude/b2-scale-kinds`). `scaleTests.js`: one table `kind -> { run, verdict, rank }` replaces the ternary chain, the verdict rule and the three filters of `runScaleTests`. Removes 4 places that each list the kinds; a new kind is one line. Behaviour kept for an unknown kind (runs as a failure test, verdict Doesn't Scale). Guard: `judgeScaleUnits.test.js`, `judgeChaos.test.js`, `judgeScale.test.js`; needs a test first for the order, the verdict of load, stress and failure, and the skip after a failure (added in PR 1).
2. **Workspace repository** (`claude/b2-workspace-repo`). New `repositories/workspaceRepo.js` holds `readRow`, the versioned half write (`saveHalf`'s database part) and `clear`; `workspaceController.js` keeps HTTP and JSON text. Same PR: `putCanvas` and `putFiles` become one `putDocument(half, validate)`. Removes the duplicated handler and moves 40 lines of Mongo out of the controller. Touches `workspaceController.js` (and `accountDeletion.js` only if it shares a query). Guard: `workspace.test.js` (678 lines: races, 409, attempted mark, deleted-user guard), `workspaceFiles.test.js`, `accountDeletion.test.js`. Tests stub `Workspace.findOneAndUpdate`, so the repository must keep calling the model the same way.
3. **Submission repository** (`repositories/submissionRepo.js`). **Done** (branch `claude/b2-submission-repo`; `test/submissionPaths.test.js` pins the paths that had no test first). `trim`, the list and get projections and the pending/queued counts leave `submissionController.js`; `judgeQueue.js` gets its `claim`, `finish`, `requeue`, `expire` writes from the same module, so the field names (`status`, `attempt`, `leaseUntil`, `pending`) live in one file. Guard: `submissions.test.js` (1326 lines), `judgeRunner.test.js` (timing tests: rerun alone), `accountDeletion.test.js`. Larger than 2, so after it.
4. **Split `judgeByPhase` in `judge.js`** into "choose the tests" and "run the code stages". Only if the owner finds it hard to read; it is one long function with comments, not a duplicated branch. Guard: `judgeHld`, `judgePartial`, `judgeCore`. Not started.

## Not planned (taste only)
Moving `models/Judge.js` pieces around, renaming helpers, a class for the judge queue, a strategy per verdict.

## Rules for every PR
Keep exported names or update every importer in the same PR; add a test that pins today's behaviour in its own commit before moving code; update `docs/JUDGE.md` where a file name changes; run the narrow tests, then the full suite once.
