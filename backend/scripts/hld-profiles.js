// Writes each problem's HLD profiles into its judge file (JUDGE.md 5.7): what the reference solution does per call of each contract function, and per
// message its consumers handle, by kind (reads, writes, cache gets and fills, publishes, outside calls).
// Why generated and not written by hand: the HLD judge must charge a design without code what the problem's own working code costs, so the numbers come
// from running that code. Why stored and not worked out at startup: the browser's Run needs them too, and running Python on every start would be slow.
// test/judgeHld.test.js fails when a stored profile no longer matches the reference, so a changed solution can't leave stale numbers behind.
//   node scripts/hld-profiles.js            write every judge file
//   node scripts/hld-profiles.js --check    exit 1 when any stored profile differs (what the test runs)
const fs = require('fs')
const path = require('path')
const { referenceProfiles } = require('../test/hldKit')

const DIR = path.join(__dirname, '..', '..', 'content', 'judges')
const check = process.argv.includes('--check')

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
