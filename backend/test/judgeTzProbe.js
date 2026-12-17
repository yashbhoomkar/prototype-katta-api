// Not a test: a child process for judgeDeterminism.test.js. Why a child process: the machine's time zone is read when
// Node starts, so a test can only change it by starting Node again with another TZ.
// It judges reader code that asks datetime for everything that used to depend on the time zone, and prints the answers.
const { runService } = require('./judgeKit')

const SOURCE = `
import datetime
def t():
    D = datetime.datetime
    naive = D(1970, 1, 2, 3, 4, 5)
    return {
        'naive_timestamp': naive.timestamp(),
        'naive_astimezone': naive.astimezone().isoformat(),
        'naive_astimezone_tz': naive.astimezone(datetime.timezone(datetime.timedelta(hours=-3))).isoformat(),
        'now_astimezone': D.now().astimezone().isoformat(),
        'now_timestamp': D.now().timestamp(),
        'fromtimestamp': D.fromtimestamp(86400).isoformat(),
        'fromtimestamp_tz': D.fromtimestamp(86400, datetime.timezone.utc).isoformat(),
        'date_fromtimestamp': datetime.date.fromtimestamp(86400).isoformat(),
        'utcnow': D.utcnow().isoformat(),
        'today': datetime.date.today().isoformat(),
        'aware_timestamp': D(1970, 1, 2, tzinfo=datetime.timezone.utc).timestamp(),
    }
`

;(async () => {
  const sc = await runService(SOURCE, [['t']])
  process.stdout.write(JSON.stringify({ offset: new Date(0).getTimezoneOffset(), value: sc.steps[0].value }))
  process.exit(0)
})()
