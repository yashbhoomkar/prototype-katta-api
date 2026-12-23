// tests: `katta.gcp` Batch (plan section 13): the official list's operations are there; a job's description builds as in
// the docs and create_job says what to use instead. No job is simulated and no cloud is called.
const { test, before } = require('node:test')
const assert = require('node:assert')
const K = require('./judge2LldKit')
const { coverage } = require('./judge2LldCloudKit')

let runtime
before(async () => { runtime = await K.getPythonRuntime() })

const parts = () => [K.queuePart('jobs', 'queues:\n  jobs: {}\n')]

test('every listed Batch operation exists and takes its parameters', () => {
  coverage(runtime, { cloud: 'gcp', library: 'katta.gcp', file: 'from katta.gcp import batch_v1', parts: parts(), finished: ['gcp.batch'], prelude: `
batch_v1 = names["batch_v1"]
def find(service, cls):
    return getattr(batch_v1, cls)
def make(service, cls):
    return getattr(batch_v1, cls)()
ERROR = names["exceptions"].GoogleAPICallError
` })
})

// Why: copied code must reach the clear message, not fail on a missing class on the way
test('the job of the docs builds, create_job names what to use, and there are no jobs', async () => {
  const code = `from katta.gcp import batch_v1, exceptions

def handle():
    client = batch_v1.BatchServiceClient()
    runnable = batch_v1.Runnable()
    runnable.script = batch_v1.Runnable.Script()
    runnable.script.text = "echo hello"
    task = batch_v1.TaskSpec()
    task.runnables = [runnable]
    task.compute_resource = batch_v1.ComputeResource(cpu_milli=2000, memory_mib=16)
    group = batch_v1.TaskGroup(task_count=4, task_spec=task)
    instances = batch_v1.AllocationPolicy.InstancePolicyOrTemplate(policy=batch_v1.AllocationPolicy.InstancePolicy())
    job = batch_v1.Job(task_groups=[group], allocation_policy=batch_v1.AllocationPolicy(instances=[instances]))
    job.logs_policy = batch_v1.LogsPolicy(destination=batch_v1.LogsPolicy.Destination.CLOUD_LOGGING)
    request = batch_v1.CreateJobRequest(job=job, job_id="j1", parent="projects/p/locations/us-central1")
    found = []
    for call in (lambda: client.create_job(request),
                 lambda: client.get_job(name=client.job_path("p", "us-central1", "j1"))):
        try:
            call()
        except exceptions.GoogleAPICallError as e:
            found.append([type(e).__name__, e.message])
    return [found, list(client.list_jobs(parent=request.parent)), batch_v1.JobStatus.State.SUCCEEDED.name]
`
  const { trace, result } = await K.runWorld({ code, parts: parts() })
  assert.ok(result.ok, JSON.stringify(result.violations))
  assert.strictEqual(trace.error, null, JSON.stringify(trace.error))
  const [found, jobs, state] = trace.response
  assert.deepStrictEqual(found.map((f) => f[0]), ['MethodNotImplemented', 'NotFound'])
  assert.match(found[0][1], /worker part that reads a queue/)
  assert.deepStrictEqual([jobs, state, trace.hops.filter((h) => h.part !== 'app').length], [[], 'SUCCEEDED', 0])
})
