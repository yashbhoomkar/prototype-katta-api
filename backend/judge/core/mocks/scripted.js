'use strict'
// Why this file exists: JUDGE.md 5.3 says an external service is "the problem's mock, scriptable by the test (a
// declined card, a timeout)". Every mock shares this base so the scripting works the same for all of them and the
// calls are recorded the same way for "expect_external".
const { SdkError } = require('../errors')
const { clone } = require('../values')

class ScriptedMock {
  // functions: { name: (args, state) => result }; behaviours: { name: (args, state) => ({ result } | { error, message }) }
  constructor(name, { functions, behaviours = {} }) {
    this.name = name
    this.functions = functions
    this.behaviours = behaviours
    this.state = { counter: 0 }
    this.scripts = new Map() // function name -> queue of behaviours, used first-in first-out, one per call
    this.calls = [] // every call, in order: { fn, args }
  }

  // script(fn, behaviour, times): the next `times` calls of fn behave as told. behaviour is a named one of this
  // mock ("decline", "timeout") or { result } or { error, message }.
  script(fn, behaviour, times = 1) {
    if (!this.functions[fn]) throw new SdkError('AttributeError', `external '${this.name}' has no function '${fn}'`)
    const resolved = typeof behaviour === 'string' ? this.behaviours[behaviour] : behaviour
    if (!resolved) throw new Error(`mock ${this.name} has no behaviour ${JSON.stringify(behaviour)}`)
    const queue = this.scripts.get(fn) || []
    for (let i = 0; i < times; i++) queue.push(resolved)
    this.scripts.set(fn, queue)
  }

  // runs one call: a scripted behaviour first, else the mock's own function
  call(fn, args) {
    if (!Object.prototype.hasOwnProperty.call(this.functions, fn)) throw new SdkError('AttributeError', `external '${this.name}' has no function '${fn}'`)
    this.calls.push({ fn, args: clone(args) })
    const queue = this.scripts.get(fn)
    if (queue && queue.length) {
      const b = queue.shift()
      const out = typeof b === 'function' ? b(args, this.state) : b
      if (out.error) throw new SdkError(out.error === 'timeout' ? 'ExternalTimeout' : 'ExternalError', out.message || String(out.error))
      return clone(out.result)
    }
    return clone(this.functions[fn](args, this.state))
  }

  countCalls(fn, matchArgs) {
    return this.calls.filter((c) => (fn === undefined || c.fn === fn) && (matchArgs === undefined || matchArgs.every((a, i) => a === null || JSON.stringify(c.args[i]) === JSON.stringify(a)))).length
  }
}

module.exports = { ScriptedMock }
