# problem-gen: from the context repo to a judged problem

One command makes a whole problem folder (`content/problems2/<slug>/`), its list entry (`content/problems/<slug>.json`) and runs
both judges on it. It exists so that nobody copies statements, tests or drawings by hand 128 times.

```
cd backend && node scripts/problem-gen <author folder>                        # everything; the last lines say what to fix
cd backend && node scripts/problem-gen <author folder> correct/sql-x wrong/y  # judge only these, while writing them
```

The statement, the tests, the drawings, their sizes and the work per request come from the context repo (`CONTEXT`, default
`../../context`). For the first 12 problems (25-MORE-PROBLEMS.md) each endpoint's p99, the horizon, the targets and the caps are read too; a value in
`spec.yaml` wins, and a cap never falls below what our own drawings need. The author folder (not committed: the content is the truth afterwards) holds only what an author can say:

| File | What it holds |
|---|---|
| `spec.yaml` | story, callers, fields, `when` of each error, rules the statement lacks, sample requests, one line per design |
| `model.py` | the rules as plain Python: one method per endpoint, named by `fn`; helpers are called as `self.x()` |
| `correct/<store>-<name>/` | the reader's files of 3 different good designs; `<store>` is `sql`, `kv`, `docs` or `wide` |
| `solution.yaml` | the text of the Solution tab about one of the good designs: `design, title, summary, how (3 to 5), why (2 to 4), tradeoffs (2 or 3)`; copy the form of `content/problems2/url-shortener/lld/solution.yaml` |
| `wrong.yaml` | flawed designs as changes of a good one: `name: {base, subs: [{old, new, file?}]}` |

## spec.yaml

```yaml
no: 45                      # the number in the context repo
name: card                  # part names: card_server.py, card_db.sql, card_table.yaml (kv), card_docs.yaml, card_rows.cql (wide),
                            # card_cache (made by itself when the code says redis("card_cache")), card_jobs.yaml + card_worker.py
topics: [transactions, databases]
updated: "2026-12-23"
story: |                    # what people do, never a hint at the design; name the product; at most 6 short lines
callers: {shopper: "Shopper's app | Buys a card."}
endpoints:                  # keys exactly as in the statement's table
  POST /cards:
    {fn: sell, title: Buy a card, by: shopper, retry: false,       # retry: true if sending it again changes nothing
     params: {}, body: {cents: "int 500..50000 = 5000 | ..."}, out: {card_code: "str = GC7K | ..."},
     errors: {invalid_amount: when it happens}, rules: [...], work: [...]}
more_rules: []              # rules a test needs and the statement does not say (`rules:` replaces the statement's own)
peak_note: ...
records: [{name: card, record_bytes: 200, initial_records: 1000000, growth_per_day: 10000, note: ...}]
skew: {fraction: 0.01, share: 0.1, note: ...}
sample: {record: {send: POST /cards, body: {cents: 5000}, keep: [card_code]}, endpoints: {POST /cards: [{body: {cents: 5000}}], ...}}
designs: {sql-card-row: one line on how it works, ...}
```

- A field is `type limits = example | description`: `str 1..64`, `int 0..`, `num`, `bool`, `enum a,b`; `name?` may be missing;
  `{list: {...} or "str = a | x", max: 50, about: ...}` (`more: [b, c]` adds values to its example, for a list whose rules want two or more); `{object: {...}, about: ...}`. The examples of one endpoint must agree with each other.
- `sample`: `{n}` is a number no other request has, `{field}` a field kept from a record; `keep` holds every path parameter of every
  endpoint that `paths` does not give, and at least one field. A kept field must be in the answer of `record.send`; its own path parameters are filled as `<name>-0` to `<name>-9`.
  Every request of the sample must succeed, also the second time for the same record. If a success uses
  up its record or needs another request first, give the sample request `before: [{send, body, keep}]` (sent just before it, not measured;
  `{n}` is the same number in all of them). A path that takes only a certain form gets `paths: {name: "name{n}"}`.
  A `{field}` in a body is filled only from a value in the answer of `record.send`; each request in `before:` needs its own `paths:`.
  Put a text with a comma in quotes when it stands inside `[...]`.
- `query: {"GET /homes/{home_id}/reviews/after/{after}": [after]}` moves a value of the statement's path into the query string, in the
  endpoint and in all tests: the key, also under `endpoints:`, is then `GET /homes/{home_id}/reviews`, with `query: {after: "str = 0 | ..."}` beside `params`, and the
  sample sends `{query: {after: "0"}}`. Do this for every page, day, range or other value that no answer of `record.send` holds. An id
  that is in the body of `record.send` can instead be answered by it: add it to its `out`.
- A race takes exactly 2 requests: a test with more in one `at_once` is cut to 2 with `edit`, and what follows is counted again.
- `advances: ["61s", "1d"]` with `advances_why`: clock moves past every time limit of the problem.
- `edit: {drop: [ids], tests: {id: {steps: ...}}}` changes a test that the statement does not support; its steps are written in the `query:` form. Say why in the report.
- `lld_skips` entries are `{test: L-G12, reason: at least 10 characters}`. A field or path value named `from` cannot be declared in a
  sample (a Python word): rename it on the page, or read it from the whole body.
- `lld_outside: {requests_per_second: 5000, file: |...}` goes to `lld.yaml` as `outside_service`, unchanged, for a problem whose code calls another
  company. The part is added with `lld_parts: [{file: x.yaml, part: {id: x, kind: external-service}, from: [<name>_worker]}]`, and each good design keeps a file `x.yaml`.
- Rare: `costs`, `hidden`, `hld_designs`, `hld_generic`, `lld_generic`, `lld_skips`, `lld_sizes`, `lld_parts`, `caps`, `drain_s` go to the files as they are.

## Rules

- A stranger must solve it from the page alone. What a test needs and the page does not say is a fault of the page: add a rule.
  Sorting of lists, what a repeat answers, the unit of times and what an unknown id gives are the usual gaps.
- An error's `when` names the field it is about; for a 400 it says the limit. The page builds the function's text from it.
- The three good designs differ in how they work (row lock, conditional write, one document, a counter), not only in the store.
  Any store call may fail: that gives 503, never a wrong answer. No cache unless it is what the design is about.
- Flawed designs: 4 to 7, taken from the names in the test file, so that every test fails at least one (the last lines say which
  tests lack one). One mistake each. A wrong name that is not in the table needs `flaw:` and `tests:`.
- First lines of a server file: `# <name>_server.py -- the server's handlers. Copies are set on the canvas.` and
  `# Sample (correct): <store>; <how it works>.` (the generator changes this line in the flawed ones).
- The code of the design in `solution.yaml` is shown to readers: no "judge", no test ids, no `problem.yaml` in it (write "the problem").
  A number in the text must stand in the page or in that code. Pick the design an experienced engineer would build first.
- Every function, table and chosen number has a short `Why`. Plain words, no em dashes, no company's real figures.
- A judge fault: smallest example in the report, no workaround. Never change `judge2/`.
