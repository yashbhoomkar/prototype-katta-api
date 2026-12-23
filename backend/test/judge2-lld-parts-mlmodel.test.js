// tests: the model endpoint part and `ml_model(name)` (L16b): answers from the file, token counts, the quota, faults,
// wiring and the starting file.
const { test, before } = require('node:test')
const assert = require('node:assert')
const { runWorld, mlPart, getPythonRuntime } = require('./judge2LldKit')
const { managedChecks } = require('./judge2LldManagedKit')

before(async () => { await getPythonRuntime() })

const run = (body, text) => runWorld({ code: `from katta import ml_model\nm = ml_model("llm")\ndef handle():\n${body.map((l) => `    ${l}`).join('\n')}\n`, parts: [mlPart('llm', text)] })

// Why: the same prompt must always give the same answer, or no test could check what a design did with it
test('generate and predict answer from the file and count tokens', async () => {
  const out = await run(['a = m.generate("About a REFUND please")', 'b = m.generate("hello there", max_tokens=1)', 'p = m.predict([{"age": 30}, {"age": 9}])["predictions"]',
    'return [a["text"], a["usage"]["totalTokens"], b["text"], b["stop_reason"], p]'],
    'answers:\n  - {contains: refund, text: Five days.}\ndefault_answer: Nothing to say\npredictions:\n  - {input: {age: 30}, output: 0.2}\ndefault_prediction: 0.5\n')
  assert.equal(out.trace.error, null, out.trace.error?.message)
  assert.deepEqual(out.trace.response, ['Five days.', 9, 'Noth', 'max_tokens', [0.2, 0.5]])
})

// Why: tokens are what runs out first, whatever the number of requests
test('the token quota of a minute throttles', async () => {
  const out = await run(['for _ in range(5):', '    m.generate("x" * 400)'], 'tokens_per_minute: 250\n')
  assert.match(out.trace.error.message, /ThrottlingException/)
})

managedChecks({ kind: 'ml-model', factory: 'ml_model', call: 'm.generate("hi")', bad: 'tokens_per_minute: 0\n', badWord: /tokens_per_minute/ })
