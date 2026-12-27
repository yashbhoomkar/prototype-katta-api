# Names both sides use in the cases.
SH = "shardId-000000000000"


def put(data, key="a", **kw):
    r = k.put_record(StreamName=S, Data=data, PartitionKey=key, **kw)
    return r["ShardId"]


def it(kind="TRIM_HORIZON", shard=SH, **kw):
    return k.get_shard_iterator(StreamName=S, ShardId=shard, ShardIteratorType=kind, **kw)["ShardIterator"]


def recs(i, **kw):
    time.sleep(1)
    r = k.get_records(ShardIterator=i, **kw)
    return [x["Data"] for x in r["Records"]]
