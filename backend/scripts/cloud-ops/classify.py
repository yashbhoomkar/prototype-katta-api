"""Run-time or management: every operation is classified here by rule, never by hand in the output.

run-time   = application code calls it while serving requests or doing work (katta must support it)
management = creates or configures resources (katta only says where to set it)
"""
import re

# WHY: verbs that change something; they are run-time only when what they change is data (see DATA_NOUNS).
CHANGE_VERBS = set('''create delete update modify put set add remove register deregister enable disable attach detach
associate disassociate tag untag start stop reboot terminate cancel import export promote failover purchase patch upsert
insert replace reset revoke authorize accept reject restore rotate replicate apply upgrade provision release change
allocate copy move resume pause suspend activate deactivate merge split rebuild configure define deploy undeploy
rename assign unassign destroy recover purge regenerate switch increase decrease monitor unmonitor schedule
allow deny clear subscribe unsubscribe unpeer peer complete abort restart redeploy reimage deallocate
generalize undelete archive unarchive lockdown opt approve validate migrate retry resize swap backup'''.split())

# WHY: verbs that only look; run-time unless they look at configuration or at a resource (see RESOURCE_NOUNS).
READ_VERBS = set('get list describe head exists check reload fetch read show lookup count view'.split())

# WHY: these words name configuration wherever they appear, so both reading and changing them is management.
CONFIG_WORDS = set('''policy tag tagging acl iam backup lifecycle quota limit capacity replication role permission
configuration config setting cors website versioning encryption replica logging notificationchannel alarm dashboard
access versioned retention ownership accelerate analytics inventory metrics throttling provisioned concurrency
autoscaling scaling certificate firewall subnet vpc endpointconfig kms'''.split())

# WHY: words that name a resource you set up once; reading one (DescribeTable, ListClusters) is management too.
RESOURCE_WORDS = set('''table cluster instance bucket container share namespace account database stream topic queue
subscription domain distribution zone pool workspace project region location provider rule trigger pipeline
application environment fleet nodegroup runtime layer version alias statemachine activity keyring workflow server
processor channel connection pipe archive bus registry schema index indexer datasource skillset collection
space organization team engine datastore catalog crawler connector stack template profile catalogue plan
operation datacenter gateway listener targetgroup balancer host integration authorizer stage deployment model'''.split())

# WHY: things that hold the application's own data, in any service; creating or deleting one is everyday work.
DATA_NOUNS = set('''object item record message row document event blob entity file directory multipartupload upload part
data point metric log logentry logevent trace span task execution job query session lease lock transaction batch value
content vector segment email sms notification payload answer response prompt conversation turn chunk
timeseries telemetry action run request token signature plaintext ciphertext datakey mac random presignedurl'''.split())

# WHY: the trailing words say which side of a data thing is meant, not a different thing (set_blob_metadata is blob).
MODIFIERS = ('batch', 'metadata', 'properties', 'status', 'stream', 'url', 'async', 'unary', 'bytes', 'string',
             'filename', 'fromurl', 'ifexists', 'if', 'exists', 'all', 'results', 'result')

# WHY: what follows one of these says how or from where, not what the operation is about.
PREPOSITIONS = ('with', 'for', 'by', 'from', 'to', 'in', 'on', 'of')

# WHY: prefixes that wrap a real verb (BatchCreate..., AdminDeleteUser, begin_delete); the real verb decides.
WRAPPERS = ('begin', 'batch', 'bulk', 'admin', 'async', 'safe')


def words(name):
    """WHY: PascalCase (AWS), snake_case (Python) and camelCase must classify the same way."""
    name = re.sub(r'([A-Z]+)([A-Z][a-z])', r'\1_\2', name)
    name = re.sub(r'([a-z0-9])([A-Z])', r'\1_\2', name)
    return [w for w in name.lower().split('_') if w]


def singular(word):
    """WHY: ListQueues and CreateQueue speak of the same noun; a rough rule is enough for table lookups."""
    if word.endswith('ies'):
        return word[:-3] + 'y'
    if re.search(r'(sses|xes|ches|shes|uses|ases)$', word):
        return word[:-2] if not word.endswith('ases') else word[:-1]
    if word.endswith('s') and not word.endswith(('ss', 'us', 'is', 'cors', 'kms', 'sms')):
        return word[:-1]
    return word


# WHY: mixins every generated Google client carries (IAM, locations, long-running-operation plumbing): not this service.
MIXINS = re.compile(r'(iam_policy|iam_permissions)$|^(cancel|delete|get|list|wait)_(operation|operations|location|locations)$')


def classify(spec, op_name, owner=''):
    """WHY one entry point: order of the rules is the classification, so it must be readable in one place.

    spec: the service's row of services.py. op_name: the bare method or operation. owner: class or group for methods
    that carry no noun of their own (BlobClient.delete_... is fine, DocumentReference.delete is not).
    """
    full = f'{owner}.{op_name}' if owner else op_name
    if MIXINS.search(op_name):
        return 'management'
    # 1. per-service exceptions beat everything (they exist because a general rule reads this name wrongly)
    for use, patterns in (('run-time', spec.get('run', ())), ('management', spec.get('manage', ()))):
        if any(re.search(p, full) for p in patterns):
            return use
    # 2. services no code calls, and control-plane-only SDKs: management unless excepted above
    if spec.get('settings_only') or spec.get('default') == 'management':
        return 'management'
    ws = words(op_name)
    while len(ws) > 1 and ws[0] in WRAPPERS:
        ws = ws[1:]
    verb, rest = ws[0], [singular(w) for w in ws[1:]]
    # 3. a bare verb (delete, create) or verb+preposition (create_from_x) speaks of the class it is on
    if (not rest or rest[0] in PREPOSITIONS) and owner:
        rest = [singular(w) for w in words(re.sub(r'(Client|Proxy|Reference|Operations|API)$', '', owner.split('.')[-1]))] + rest
    data = DATA_NOUNS | set(spec.get('data', ()))
    head = list(rest)
    # cut "with/for/by/from/to ..." : those words describe how, not what
    for i, w in enumerate(head):
        if w in PREPOSITIONS and i:
            head = head[:i]
            break
    while len(head) > 1 and head[-1] in MODIFIERS:
        head = head[:-1]
    joined = ''.join(head)
    last = head[-1] if head else ''
    is_data = joined in data or last in data
    if verb not in CHANGE_VERBS and verb not in READ_VERBS:
        return 'run-time'  # query, send, receive, publish, invoke, sign, ... : doing work
    # 4. configuration words, unless the service says that word is its data (IAM-like services)
    if any(w in CONFIG_WORDS and w not in data for w in rest):
        return 'management'
    if verb in READ_VERBS:
        return 'management' if not is_data and (last in RESOURCE_WORDS or joined in RESOURCE_WORDS) else 'run-time'
    return 'run-time' if is_data else 'management'
