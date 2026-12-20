import sys; sys.path.insert(0,'..')
from ins import apply
apply({
'models/Judge.js':[
 ('const FORMAT','the one file format this validator knows; a file with another number is refused rather than half read'),
 ('const NAME_REGEX',['the shapes of names: NAME_REGEX for functions and outside services (they become names in Python), IDENT_REGEX for type and field names,','TEST_ID_REGEX for test ids (they appear in results and URLs)']),
 ('const MAX_STEPS','a longest test of 200 steps keeps one scenario well inside the line and call budgets'),
 ('const TITLE_MAX','a test title is shown whole in a result, so it is kept short enough for one line of the page'),
 ('const FUNCTION_KEYS','the keys a function may have: an unknown one is refused, so a typo cannot silently leave a figure at its default'),
 ('const HTTP_KEYS','the keys of an `http` and the shape of its path; a path parameter is a {name}, which must be a parameter of the function (checked below)'),
 ('const CAP_KEYS','the caps a problem sets on how far a design may scale (JUDGE.md 8.2); each is required, so no design is judged with an open limit'),
 ('const TEMPLATE_KINDS','the kinds of file a problem may give a starting template for'),
 ('const FAULTS','the one-word faults a step may inject; the object form (a part that fails) is checked apart'),
 ('const CHAOS_EVENT_KEYS','the keys of a chaos event and the fields each traffic shape takes, so a field of the wrong shape is refused by name'),
 ('const CHAOS_PASS_KEYS','the pass criteria of a chaos test, and the figures `generic.chaos` may tune for each generic one'),
 ('const REMOVE_MODES','what a failure test may take away: one part at a time, or a whole zone'),
 ('const isNum','finite only: NaN and Infinity pass `typeof number` but would break every figure computed from them'),
 ('const isPositiveInt','counts (instances, calls, times) must be whole and above zero'),
 ('const fail = (path','every problem is collected with its file and path, so one run of the validator lists all of them'),
 ('const claimId','a test id is unique in the file and never starts with the prefix the judge\'s own tests use, so a result names exactly one test'),
 ('const checkRefs','a `$name` in a step must refer to a name an earlier call remembered, so the mistake is found at load and not when a reader runs it'),
 ('const callOk','a call must name a function of the problem and give as many arguments as it has parameters'),
 ('const only','a step has only the keys of its own kind, so a misplaced key is refused instead of ignored'),
 ('const faultProblems','checks one fault step: the object form (a part that fails) or one of the one-word faults with its own keys'),
 ('const groupOf','a test with no group is the problem\'s own'),
],
})
def sub(f,a,b):
    s=open(f).read(); assert a in s,(f,a); open(f,'w').write(s.replace(a,b,1))
sub('judge/core/constants.js',"(step 3 reads it)","(the scale stage's profiles read it)")
sub('judge/core/engine.js',"(step 2 passes the canvas rules)","(judge.js passes the canvas rules)")
sub('judge/core/engine.js',"(step 2 supplies the canvas rules through options.allow)","(judge.js supplies the canvas rules through options.allow)")
sub('judge/core/index.js',"as one verdict (step 2)","as one verdict")
sub('judge/core/index.js',"// the scale stage (step 3):","// the scale stage:")
sub('judge/core/scaleStage.js',"Wires step 3 in the order","Wires the scale stage in the order")
sub('judge/core/scenario.js',"everything step 2 and 3 need and nothing else","everything the later stages need and nothing else")
sub('judge/core/world.js',"(checked in step 2)","(checked by the compile stage)")
sub('judge/core/world.js',"step 3 builds the profiles from this list","the scale stage builds the profiles from this list")
