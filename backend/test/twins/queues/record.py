#!/usr/bin/env python3
"""Records what ElasticMQ (the SQS calls) and RabbitMQ (broker behaviour) answer to the cases of this folder.

Usage: python test/twins/queues/record.py   (needs Docker and `pip install boto3 pika` outside the repo)
Why two products: there is no local SQS; ElasticMQ speaks its API, RabbitMQ shows how a real broker behaves. Where
both differ from AWS's documentation, the documentation is right and differences.yaml says so with the link.
Only a local endpoint with made-up keys is ever called.
"""

import glob
import json
import os
import socket
import subprocess
import time

import boto3
import pika

HERE = os.path.dirname(os.path.abspath(__file__))
ELASTICMQ, RABBITMQ = "softwaremill/elasticmq-native", "rabbitmq:4"


def free_port():
    # Why asked from the system: a fixed port could belong to another session's server
    with socket.socket() as s:
        s.bind(("127.0.0.1", 0))
        return s.getsockname()[1]


def start(image, inner):
    port, name = free_port(), f"twin-queues-{os.getpid()}-{inner}"
    subprocess.run(["docker", "run", "-d", "--rm", "--name", name, "-p", f"127.0.0.1:{port}:{inner}", image],
                   check=True, capture_output=True)
    return port, name


class Bound:
    """The reader's queue("name"): boto3's client with the queue's URL filled in."""

    def __init__(self, client, url):
        self.client, self.url = client, url

    def __getattr__(self, method):
        call = getattr(self.client, method)

        def bound(*args, **kwargs):
            if method != "get_queue_url":
                kwargs.setdefault("QueueUrl", self.url)
            return call(*args, **kwargs)
        return bound


def attributes(client, settings, urls):
    out = {}
    if settings.get("type") == "fifo":
        out["FifoQueue"] = "true"
        out["ContentBasedDeduplication"] = str(bool(settings.get("content_based_deduplication"))).lower()
    if "visibility_timeout_seconds" in settings:
        out["VisibilityTimeout"] = str(settings["visibility_timeout_seconds"])
    if "dead_letter" in settings:
        dead = urls[settings["dead_letter"]["queue"]]
        arn = client.get_queue_attributes(QueueUrl=dead, AttributeNames=["QueueArn"])["Attributes"]["QueueArn"]
        out["RedrivePolicy"] = json.dumps({"deadLetterTargetArn": arn,
                                           "maxReceiveCount": settings["dead_letter"]["max_receive_count"]})
    return out


def sqs_env(client, number, case):
    urls = {}
    # Why the dead-letter queue first: its ARN goes into the other queue's policy
    for name, settings in sorted(case["queues"].items(), key=lambda q: "dead_letter" in q[1]):
        real = f"c{number}-{name}" + (".fifo" if settings.get("type") == "fifo" else "")
        urls[name] = client.create_queue(QueueName=real, Attributes=attributes(client, settings, urls))["QueueUrl"]
    env = {name: Bound(client, url) for name, url in urls.items()}
    real_url = env["jobs"].get_queue_url

    # Why mapped: the case names queues as the reader does, the server has one name per case
    def get_queue_url(QueueName):
        return real_url(QueueName=urls[QueueName].rsplit("/", 1)[-1] if QueueName in urls else QueueName)
    env["jobs"].get_queue_url = get_queue_url
    return env


def rabbit_env(connection, number, case):
    """The verbs of the behaviour cases on a real broker: a channel is a worker."""
    admin = connection.channel()
    name = lambda q: f"c{number}-{q}"
    for q in case["queues"]:
        admin.queue_declare(name(q), durable=True)
    for topic, subscribers in case["topics"].items():
        admin.exchange_declare(name(topic), "fanout")
        admin.exchange_declare(name(topic) + "-kind", "direct")
        for q, kind in subscribers.items():
            if kind is None:
                admin.queue_bind(name(q), name(topic))
            else:
                admin.queue_bind(name(q), name(topic) + "-kind", routing_key=kind)
    held, seen = {}, {}

    def put(body, queue="jobs"):
        admin.basic_publish("", name(queue), body.encode())

    def publish(body, kind):
        admin.basic_publish(name("events"), "", body.encode())
        admin.basic_publish(name("events") + "-kind", kind, body.encode())

    def take(queue="jobs"):
        time.sleep(0.1)
        worker = connection.channel()
        method, _, body = worker.basic_get(name(queue))
        if method is None:
            worker.close()
            return None
        held[body.decode()] = (worker, method.delivery_tag)
        seen[body.decode()] = method.redelivered
        return body.decode()

    def ack(body):
        worker, tag = held.pop(body)
        worker.basic_ack(tag)
        worker.close()

    # Why closing: the broker gives back what a lost worker had not acknowledged
    def crash(body):
        worker, _ = held.pop(body)
        worker.close()
        time.sleep(0.1)

    return {"put": put, "publish": publish, "take": take, "ack": ack, "crash": crash,
            "redelivered": lambda body: seen[body]}


def run(env, case):
    exec(open(os.path.join(HERE, "plain.py")).read(), env)
    out = []
    for step in case["steps"]:
        if isinstance(step, dict) and "wait" in step:
            time.sleep(step["wait"] / 1000)
            continue
        try:
            if isinstance(step, dict):
                exec(step["do"], env)
                out.append("ok")
            else:
                out.append(env["plain"](eval(step, env)))
        except Exception as e:
            out.append(env["failure"](e))
    return out


def write(file, version, cases, one):
    lines = [f"    {json.dumps(c['name'])}: {json.dumps(one(i, c))}" for i, c in enumerate(cases)]
    # Why one line per case: a re-record then shows which case changed
    with open(file[:-5] + ".recorded.json", "w") as out:
        out.write('{\n  "version": %s,\n  "cases": {\n%s\n  }\n}\n' % (json.dumps(version), ",\n".join(lines)))
    print(f"{version}: {len(lines)} cases from {os.path.basename(file)}")


def main():
    names = []
    try:
        mq_port, n = start(ELASTICMQ, 9324)
        names.append(n)
        rabbit_port, n = start(RABBITMQ, 5672)
        names.append(n)
        client = boto3.client("sqs", endpoint_url=f"http://127.0.0.1:{mq_port}", region_name="us-east-1",
                              aws_access_key_id="test", aws_secret_access_key="test")
        for _ in range(100):
            try:
                client.list_queues()
                break
            except Exception:
                time.sleep(0.3)
        for _ in range(100):
            try:
                connection = pika.BlockingConnection(pika.ConnectionParameters("127.0.0.1", rabbit_port))
                break
            except Exception:
                time.sleep(0.5)
        files = sorted(f for f in glob.glob(os.path.join(HERE, "*.json")) if not f.endswith(".recorded.json"))
        for number, file in enumerate(files):
            cases = json.load(open(file))
            if os.path.basename(file) == "behaviour.json":
                write(file, "RabbitMQ 4", cases, lambda i, c: run(rabbit_env(connection, i, c), c))
            else:
                write(file, "ElasticMQ (native)", cases, lambda i, c: run(sqs_env(client, f"{number}-{i}", c), c))
    finally:
        # Why only ours: by the names we gave them
        for name in names:
            subprocess.run(["docker", "rm", "-f", name], capture_output=True)


main()
