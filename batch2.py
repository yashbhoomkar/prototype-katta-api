import sys; sys.path.insert(0,'..')
from ins import apply
apply({
'scripts/hld-profiles.js':[
 ('const DIR','where the judge files live; the script rewrites them in place'),
 ('const check','--check only reports a stale profile and exits 1 (CI), it never writes'),
 (';(async','async because running the reference solution to measure it is'),
],
'services/accepted.js':[
 ('const markOf','one grouped row as a mark: the earliest clean Accepted if there is one, else the earliest of any kind, marked assisted'),
],
'services/judgeQueue.js':[
 ('const MAX_RESTARTS','a startup put-back counts as a restart, not a failure; the third one ends the row as Judge Error, so a row that crashes the API every time cannot loop'),
 ('const randomId','one id per hand-over (the attempt) and per API process; unguessable, so a late answer from an old attempt cannot match a new one'),
 ('const stop = () =>','ends the watchdog and the retry timer and cuts off every run in flight; used when the server shuts down and by tests'),
],
'services/submissionResult.js':[
 ('const count','a count that is not a non-negative integer is stored as 0, so a forged figure never reaches the row'),
 ('const text =','only strings pass; anything else is null, so an object cannot smuggle fields through a text slot'),
 ('const bandsOf','a band series keeps only 0, 1 or 2 (JUDGE.md 7.2), cut to the length of a test; any exact figure becomes 0'),
 ('const seriesOf','see the comment above: field by field, bands only, or null'),
],
})
import re
def sub(f,a,b):
    s=open(f).read(); assert a in s,(f,a); open(f,'w').write(s.replace(a,b,1))
sub('models/Submission.js',"The heat map no longer uses it:\n// it reads the userActivity counters (models/UserActivity.js), because these rows are trimmed to 50 per problem and would undercount","The heat map does not use it:\n// it reads the userActivity counters (models/UserActivity.js), because these rows are trimmed to 50 per problem and would undercount")
sub('judge/core/constants.js',"Measured in step 1 with judge/measure.js","Measured with judge/measure.js")
