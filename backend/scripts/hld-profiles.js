// Writes each problem's HLD profiles into its judge file (JUDGE.md 5.7): what the reference solution does per call and per consumed message.
// Run by hand (`node scripts/hld-profiles.js`, `--check` in CI via test/judgeHld.test.js); stored because the browser's Run needs them and running Python at every start is slow.
const fs = require('fs')
const path = require('path')
const { referenceProfiles } = require('../test/hldKit')

// where the judge files live; the script rewrites them in place
const DIR = path.join(__dirname, '..', '..', 'content', 'judges')
// --check only reports a stale profile and exits 1 (CI), it never writes
const check = process.argv.includes('--check')

// async because running the reference solution to measure it is
;(async () => {
  let stale = 0
  for (const name of fs.readdirSync(DIR).filter((f) => f.endsWith('.json'))) {
    const file = path.join(DIR, name)
    const judge = JSON.parse(fs.readFileSync(file, 'utf8'))
    const { functions, handler } = await referenceProfiles(judge)
    const next = { ...judge, functions: judge.functions.map((f) => ({ ...f, hld: functions[f.name] || {} })) }
    if (handler) next.hldHandler = handler
    else delete next.hldHandler
    const text = JSON.stringify(next, null, 2) + '\n'
    if (text === JSON.stringify(judge, null, 2) + '\n') continue
    stale++
    if (check) console.log(`${name}: its HLD profiles differ from the reference's; run node scripts/hld-profiles.js`)
    else fs.writeFileSync(file, text)
  }
  if (check && stale) process.exit(1)
  console.log(check ? 'every HLD profile matches its reference' : `updated ${stale} judge file(s)`)
})()
