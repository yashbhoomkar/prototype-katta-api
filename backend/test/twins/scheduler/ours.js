// Runs the cron cases on our parser and compares the fire times with croniter's.
const { twin, main } = require('../frontKit')

const PROGRAM = `
from katta.parts.scheduler_cron import Cron, iso_minute
import datetime

def run(case):
    start = int(datetime.datetime.fromisoformat(case["from"]).replace(tzinfo=datetime.timezone.utc).timestamp()) // 60
    out = []
    for expr in case["steps"]:
        cron, at, times = Cron(expr), start, []
        for _ in range(case["count"]):
            at = cron.next_after(at)
            times.append(iso_minute(at))
        out.append(times)
    return out
`

const mod = twin('scheduler', PROGRAM)
module.exports = mod
if (require.main === module) main(mod, 'scheduler')
