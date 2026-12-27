// Runs the MongoDB twin cases on our document simulator and compares each step with the recording (record.py).
// Why its own folder and test: one product per module, so two people adding products do not edit the same files.
const fs = require('node:fs')
const path = require('node:path')
const { isDeepStrictEqual } = require('node:util')
const { shorten } = require('../cases')
const { runWorld, docsPart } = require('../../judge2LldKit')

const HEAD = `from katta import docs, ObjectId, ReturnDocument, OperationFailure, DuplicateKeyError, PyMongoError, BulkWriteError
from katta import InsertOne, UpdateOne, UpdateMany, ReplaceOne, DeleteOne, DeleteMany
from datetime import datetime, timedelta
import time
db = docs("db")
client = db.client
c = db["items"]
other = db["other"]

`
const indent = (text, by) => text.split('\n').map((l) => by + l).join('\n')

// Why one try per step: a real client carries on after an error, so the later steps must run.
function program(c) {
  const lines = ['def handle():', '    out = []']
  for (const step of c.steps) {
    if (step.wait) {
      lines.push(`    time.sleep(${step.wait / 1000})`)
      continue
    }
    const body = step.do ? [indent(step.do, '        '), '        out.append("ok")'] : [`        out.append(plain(${step}))`]
    lines.push('    try:', ...body, '    except Exception as e:', '        out.append(failure(e))')
  }
  return `${HEAD}${fs.readFileSync(path.join(__dirname, 'plain.py'), 'utf8')}\n\n${lines.join('\n')}\n    return out\n`
}

async function ours(c) {
  const { trace, result } = await runWorld({ code: program(c), parts: [docsPart('db', '')] })
  // Why a value, not a throw: a case our world cannot run at all is a difference to list, not a broken test
  if (!result.ok || trace.error) return [{ error: 'WorldRefused', message: JSON.stringify(result.violations || trace.error) }]
  return shorten(trace.response)
}

// One row per case: {case, steps: the numbers of the steps that differ, real, ours, recorded, expected}.
async function compare() {
  const rows = []
  for (const file of fs.readdirSync(__dirname).filter((f) => f.endsWith('.json') && !f.endsWith('.recorded.json')).sort()) {
    const cases = JSON.parse(fs.readFileSync(path.join(__dirname, file), 'utf8'))
    const recorded = JSON.parse(fs.readFileSync(path.join(__dirname, file.replace(/\.json$/, '.recorded.json')), 'utf8')).cases
    for (const c of cases) {
      const real = recorded[c.name] || []
      const got = await ours(c)
      const count = c.steps.filter((s) => !s.wait).length
      const steps = Array.from({ length: count }, (_, n) => n).filter((n) => !isDeepStrictEqual(real[n], got[n]))
      rows.push({ case: c.name, steps, real: steps.map((n) => real[n]), ours: steps.map((n) => got[n]), recorded: real.length, expected: count })
    }
  }
  return rows
}

module.exports = { compare }
