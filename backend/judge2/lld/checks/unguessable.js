// unguessable: values the service picked are all different and do not count up (codes, keys, tokens).
// Why: a description that says nobody can guess a value, or that it is random, is broken by one value for everybody
// and by a counter; neither shows in one answer.
'use strict'

const { canonical } = require('./values')

// The number at the end of a value and what stands before it. Why apart: "GC-1001" counts up as much as 1001 does
const tail = (v) => { const m = /^(.*?)(\d+)$/.exec(String(v)); return m ? [m[1], Number(m[2])] : null }

module.exports = {
  id: 'unguessable',
  paramsSchema: { type: 'object', additionalProperties: false, required: ['values'], properties: { values: { type: 'array' } } },
  check(responses, params) {
    const values = params.values.map((v) => responses.bindings[String(v).slice(1)]).filter((v) => v !== undefined)
    // Why three: two values cannot show a pattern
    if (values.length < 3) return { pass: true }
    if (new Set(values.map((v) => canonical(v))).size < values.length) return { pass: false, reason: `different requests got the same value: ${JSON.stringify(values)}` }
    const tails = values.map(tail)
    // Why the same step each time, and small: random numbers never do that by chance
    const step = tails.every(Boolean) && tails.every((t) => t[0] === tails[0][0]) ? tails[1][1] - tails[0][1] : 0
    const counts = step !== 0 && Math.abs(step) <= 10 && tails.every((t, i) => !i || t[1] - tails[i - 1][1] === step)
    return counts ? { pass: false, reason: `the values count up, so the next one can be worked out: ${JSON.stringify(values)}` } : { pass: true }
  },
}
