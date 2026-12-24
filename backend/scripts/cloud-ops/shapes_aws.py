#!/usr/bin/env python3
"""Writes katta/cloud/aws/shapes.py: what `katta.aws` needs of botocore's service models to check a request as boto3
does and to build each service's client. Run: python3 shapes_aws.py (botocore and boto3 as in requirements.txt).

WHY generated and compact: the models are megabytes of documentation; a request check needs only member names, types,
required lists and minimums (botocore checks nothing else before sending).

A service is added by naming it in SERVICES below; the run-time/management split is read from cloud/ops/aws.json.
"""
import json
import pathlib

import botocore.session
from botocore import xform_name
from botocore.exceptions import DataNotFoundError

from sources import version

HERE = pathlib.Path(__file__).resolve().parent
LLD = HERE.parent.parent / 'judge2' / 'lld'
OUT = LLD / 'runtime' / 'katta' / 'cloud' / 'aws' / 'shapes.py'

# WHY per service the extra names: the list calls these management, but application code reads or writes data with
# them, so the library answers them instead of refusing
SERVICES = {
    's3': ('ListObjectVersions GetObjectTagging PutObjectTagging DeleteObjectTagging GetObjectRetention '
           'PutObjectRetention PutObjectLegalHold GetBucketVersioning'),
    'dynamodb': 'DescribeTable ListTables',
    'dynamodbstreams': '',
    'sqs': 'ListQueues',
    'sns': 'ListTopics',
    'lambda': '',
    'events': '',
    'scheduler': '',
    'kinesis': 'DescribeStream ListStreams',
    'cloudfront': 'GetInvalidation ListInvalidations',
    'secretsmanager': '',
    'kms': '',
    'athena': '',
    'redshift-data': '',
    'redshift': '',
    's3vectors': '',
    'firehose': '',
    'timestream-write': 'CancelBatchLoadTask DescribeEndpoints WriteRecords',
    'timestream-query': 'Query',
    'sesv2': '',
    'ses': '',
    'pinpoint-sms-voice-v2': '',
    'pinpoint': '',
    'socialmessaging': '',
    'cloudwatch': 'DescribeAlarms',
    'logs': '',
    'xray': '',
    'bedrock-runtime': '',
    'bedrock': '',
    'bedrock-agent': '',
    'bedrock-agent-runtime': '',
    'sagemaker-runtime': '',
    'sagemaker-featurestore-runtime': '',
    'sagemaker': '',
    'cognito-idp': '',
    'cognito-identity': '',
    'stepfunctions': '',
}

# WHY by hand: SQS's JSON model names no error codes, yet the service still answers the codes of its query protocol
# (awsQueryCompatible). These are the `error.code` values of botocore 1.31.0's SQS model, the last query-protocol one.
SQS_CODES = {name: f'AWS.SimpleQueueService.{name}' for name in
             ('BatchEntryIdsNotDistinct BatchRequestTooLong EmptyBatchRequest InvalidBatchEntryId MessageNotInflight '
              'PurgeQueueInProgress QueueDeletedRecently TooManyEntriesInBatchRequest UnsupportedOperation').split()}
SQS_CODES.update(QueueDoesNotExist='AWS.SimpleQueueService.NonExistentQueue', QueueNameExists='QueueAlreadyExists')

# WHY one letter per type: the table is parsed in the browser on first use
SCALARS = {'string': 's', 'integer': 'i', 'long': 'i', 'float': 'f', 'double': 'f', 'boolean': 'b', 'timestamp': 't',
           'blob': 'B'}


def compact(service_model, roots):
    """WHY by name and then numbered: DynamoDB's AttributeValue contains itself, and most shapes repeat."""
    table, index = [], {}

    def ref(shape):
        if shape.name in index:
            return index[shape.name]
        at = index[shape.name] = len(table)
        table.append(None)
        kind, low = shape.type_name, shape.metadata.get('min')
        if kind == 'structure' and shape.is_document_type:
            # WHY its own letter: a document (S3 Vectors metadata, a tool's JSON schema) takes any JSON value
            entry = 'd'
        elif kind == 'structure':
            # WHY "u" apart: botocore refuses two members of a tagged union before sending
            entry = ['u' if shape.is_tagged_union else '{', list(shape.metadata.get('required', [])),
                     {n: ref(m) for n, m in shape.members.items()}]
        elif kind == 'list':
            entry = ['l', ref(shape.member), *([] if low is None else [low])]
        elif kind == 'map':
            entry = ['m', ref(shape.value)]
        else:
            entry = SCALARS[kind] if low is None else [SCALARS[kind], low]
        table[at] = entry
        return at

    return {name: ref(shape) for name, shape in roots}, table


def load(loader, api, kind):
    """One of the service's side models. WHY empty when absent: not every service paginates or has waiters."""
    try:
        return loader.load_service_model(api, kind)
    except DataNotFoundError:
        return {}


def build(session, api, extra, listed):
    model = session.get_service_model(api)
    answered = set(extra.split())
    run = [op for op in model.operation_names if listed.get(f'{api}.{op}') == 'run-time' or op in answered]
    empty = sorted(op for op in run if model.operation_model(op).input_shape is None)
    roots, table = compact(model, [(op, model.operation_model(op).input_shape) for op in run if op not in empty])
    codes = {}
    for shape in model.error_shapes:
        code = SQS_CODES.get(shape.name) if api == 'sqs' else None
        codes[code or shape.metadata.get('error', {}).get('code') or shape.name] = shape.name
    out = {'ops': {xform_name(op): [op, roots.get(op)] for op in run},
           'mgmt': {xform_name(op): op for op in model.operation_names if op not in run},
           'errors': codes, 'shapes': table}
    loader = session.get_component('data_loader')
    pages = load(loader, api, 'paginators-1').get('pagination', {})
    # WHY more_results too: ListObjects' next token is the last key, which is there on the final page as well
    out['pages'] = {xform_name(op): [c['input_token'], c['output_token'], c.get('limit_key'), c['result_key'],
                                     c.get('more_results')] for op, c in pages.items() if op in run}
    waiters = load(loader, api, 'waiters-2').get('waiters', {})
    # WHY the acceptors too: a waiter's answer (keep polling, done, failed) is decided by them
    out['waiters'] = {xform_name(n): [n, xform_name(c['operation']), c['delay'], c['maxAttempts'],
                                      [[a['matcher'], a['expected'], a['state'], a.get('argument')]
                                       for a in c['acceptors']]]
                      for n, c in waiters.items() if c['operation'] in run}
    return json.dumps(out, separators=(',', ':'))


def main():
    version('botocore')
    listed = {o['name']: o['use'] for s in json.loads((LLD / 'cloud' / 'ops' / 'aws.json').read_text())['services']
              .values() for o in s['operations']}
    session = botocore.session.get_session()
    rows = ''.join(f"    {api!r}: {build(session, api, extra, listed)!r},\n" for api, extra in SERVICES.items())
    OUT.write_text('"""GENERATED by scripts/cloud-ops/shapes_aws.py from botocore\'s models. Do not edit.\n\n'
                   'Why JSON text per service: only the services a design uses are parsed."""\n\n'
                   f'SERVICES = {{\n{rows}}}\n')
    print(OUT, OUT.stat().st_size, 'bytes')


if __name__ == '__main__':
    main()
