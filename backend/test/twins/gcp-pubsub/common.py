# Names both sides use in the cases.

def send(*texts, **kw):
    for t in texts:
        pub.publish(TOPIC, t.encode(), **kw).result(timeout=10)
    return len(texts)


def pull(name="reader", n=10):
    time.sleep(1)
    r = sub.pull(request={"subscription": S(name), "max_messages": n, "return_immediately": True}, timeout=10)
    return list(r.received_messages)


def data(got):
    return sorted(m.message.data.decode() for m in got)


def ack(got, name="reader"):
    sub.acknowledge(request={"subscription": S(name), "ack_ids": [m.ack_id for m in got]})


def nack(got, seconds=0, name="reader"):
    sub.modify_ack_deadline(request={"subscription": S(name), "ack_ids": [m.ack_id for m in got],
                                     "ack_deadline_seconds": seconds})
