"""One row per cloud component of content/components.json: where its operations come from and how to read them.

WHY a table: a new sidebar service is one new row, and the test fails until it has one.

Row keys: aws=botocore service names | py=targets to introspect | client=what code really imports | katta=the generic
simulated client that covers it | oss=True: common open-source client, no operation list | settings_only | default |
data=extra data nouns | run/manage=regex exceptions on "Class.method" or the bare AWS name | note | no_package
"""


def cls(dist, module, *names):
    """WHY: a hand-written or generated client class whose public methods are the operations."""
    return [('class', dist, module, n) for n in names]


def funcs(dist, module, pattern=''):
    """WHY: some SDKs (firebase-admin, functions) are module functions, not a client class."""
    return [('module', dist, module, pattern)]


def groups(dist, module, name, pattern=''):
    """WHY: management SDKs hang operation groups off one client; pattern keeps only this service's groups."""
    return [('groups', dist, module, name, pattern)]


def mgmt(pkg, name, pattern=''):
    """WHY: every azure-mgmt-* package has the same shape."""
    return groups(f'azure-mgmt-{pkg}', f'azure.mgmt.{pkg}', name, pattern)


def gcp(pkg, module, *names):
    """WHY: every google-cloud-* package has the same shape."""
    return cls(f'google-cloud-{pkg}', f'google.cloud.{module}', *names)


def oss(client, katta, note=''):
    """WHY: services spoken to with an open-source client get no list; the generic katta client stands for them."""
    return {'oss': True, 'client': client, 'katta': katta, 'note': note}


def aws(*names, **kw):
    """WHY: shorthand for a botocore row."""
    return {'aws': list(names), 'client': 'boto3 (botocore models)', **kw}


def py(client, targets, **kw):
    """WHY: shorthand for an introspected row."""
    return {'py': targets, 'client': client, **kw}


# WHY: control-plane SDKs (provisioning tools) are management by default; only the named calls do work.
CONTROL = {'default': 'management'}
# WHY: services no application code calls; the canvas and the part's file hold their settings.
SETTINGS = {'settings_only': True}

PG = 'psycopg'

# WHY the run/manage exceptions in rows below: the general rule would read those names wrongly, either set-up that looks
# like data work (bucket settings, key administration) or work that looks like set-up (start a job, open a session).
SERVICES = {
    # --- edge
    'aws.route-53': aws('route53', **SETTINGS),
    'gcp.cloud-dns': py('google-cloud-dns', gcp('dns', 'dns', 'Client', 'ManagedZone', 'Changes'), **SETTINGS),
    'azure.dns': py('azure-mgmt-dns', mgmt('dns', 'DnsManagementClient'), **SETTINGS),
    'azure.traffic-manager': py('azure-mgmt-trafficmanager',
                                mgmt('trafficmanager', 'TrafficManagerManagementClient'), **SETTINGS),
    # WHY one run-time call: an application clears the edge cache when its content changes; the rest is set up once
    'aws.cloudfront': aws('cloudfront', **CONTROL, run=[r'^cloudfront\.CreateInvalidation$']),
    'gcp.cloud-cdn': py('google-cloud-compute', gcp('compute', 'compute_v1', 'BackendBucketsClient',
                        'BackendServicesClient', 'UrlMapsClient'), **CONTROL,
                        run=[r'^UrlMapsClient\.invalidate_cache$']),
    'gcp.media-cdn': {'client': '', 'no_package': True, **SETTINGS,
                      'note': 'EdgeCache resources are not in google-cloud-network-services; configured with gcloud'},
    'azure.front-door': py('azure-mgmt-cdn', mgmt('cdn', 'CdnManagementClient', r'^(afd|profiles|routes|rule|secrets|security)'),
                           **SETTINGS),
    'aws.waf': aws('wafv2', **SETTINGS),
    'aws.shield': aws('shield', **SETTINGS),
    'gcp.cloud-armor': py('google-cloud-compute', gcp('compute', 'compute_v1', 'SecurityPoliciesClient'), **SETTINGS),
    'azure.web-application-firewall': py('azure-mgmt-network', mgmt('network', 'NetworkManagementClient',
                                         r'^web_application_firewall'), **SETTINGS),
    'azure.ddos-protection': py('azure-mgmt-network', mgmt('network', 'NetworkManagementClient', r'^ddos'), **SETTINGS),
    'aws.application-load-balancer': aws('elbv2', **SETTINGS),
    'aws.network-load-balancer': aws('elbv2', **SETTINGS),
    'aws.global-accelerator': aws('globalaccelerator', **SETTINGS),
    'gcp.cloud-load-balancing': py('google-cloud-compute', gcp('compute', 'compute_v1', 'BackendServicesClient',
                                   'ForwardingRulesClient', 'GlobalForwardingRulesClient', 'HealthChecksClient',
                                   'TargetHttpProxiesClient', 'TargetHttpsProxiesClient', 'UrlMapsClient'), **SETTINGS),
    'azure.load-balancer': py('azure-mgmt-network', mgmt('network', 'NetworkManagementClient', r'^(load_balancer|inbound_nat)'),
                              **SETTINGS),
    'azure.application-gateway': py('azure-mgmt-network', mgmt('network', 'NetworkManagementClient', r'^application_gateway'),
                                    **SETTINGS),
    # WHY not settings_only: apigatewaymanagementapi pushes to WebSocket clients from application code
    'aws.api-gateway': aws('apigateway', 'apigatewayv2', 'apigatewaymanagementapi', default='management',
                           run=[r'^apigatewaymanagementapi\.']),
    'gcp.api-gateway': py('google-cloud-api-gateway', gcp('api-gateway', 'apigateway_v1', 'ApiGatewayServiceClient'), **SETTINGS),
    'gcp.apigee': {'client': '', 'no_package': True, **SETTINGS,
                   'note': 'no official Python client for the Apigee management API (REST or discovery client only)'},
    'azure.api-management': py('azure-mgmt-apimanagement', mgmt('apimanagement', 'ApiManagementClient'), **SETTINGS),

    # --- compute: servers take HTTP requests (katta.http); their APIs provision machines
    'aws.ec2': aws('ec2', **SETTINGS),
    'aws.ecs': aws('ecs', **CONTROL, run=[r'ecs\.(RunTask|StartTask|StopTask|DescribeTasks|ListTasks|ExecuteCommand)$']),
    'aws.eks': aws('eks', **SETTINGS),
    'aws.fargate': aws('ecs', **CONTROL, run=[r'ecs\.(RunTask|StartTask|StopTask|DescribeTasks|ListTasks|ExecuteCommand)$'],
                       note='Fargate is a launch type of ECS; same API'),
    'aws.elastic-beanstalk': aws('elasticbeanstalk', **SETTINGS),
    'gcp.compute-engine': py('google-cloud-compute', gcp('compute', 'compute_v1', 'InstancesClient',
                             'InstanceGroupManagersClient', 'InstanceTemplatesClient', 'DisksClient', 'AutoscalersClient'),
                             **SETTINGS),
    'gcp.gke': py('google-cloud-container', gcp('container', 'container_v1', 'ClusterManagerClient'), **SETTINGS),
    'gcp.cloud-run': py('google-cloud-run', gcp('run', 'run_v2', 'ServicesClient', 'JobsClient', 'ExecutionsClient',
                        'TasksClient', 'RevisionsClient'), **CONTROL,
                        run=[r'(JobsClient\.run_job|ExecutionsClient\.(get|list|cancel)_|TasksClient\.(get|list)_)']),
    'gcp.app-engine': py('google-cloud-appengine-admin', gcp('appengine-admin', 'appengine_admin_v1', 'ApplicationsClient',
                         'ServicesClient', 'VersionsClient', 'InstancesClient'), **SETTINGS),
    'azure.virtual-machines': py('azure-mgmt-compute', mgmt('compute', 'ComputeManagementClient',
                                 r'^(virtual_machine|disks$|availability_sets|images)'), **SETTINGS),
    'azure.aks': py('azure-mgmt-containerservice', mgmt('containerservice', 'ContainerServiceClient'), **SETTINGS),
    'azure.container-apps': py('azure-mgmt-appcontainers', mgmt('appcontainers', 'ContainerAppsAPIClient',
                               r'^(container_apps|jobs|managed_environments)'), **CONTROL,
                               run=[r'jobs\.begin_(start|stop_execution)$', r'jobs_executions']),
    'azure.app-service': py('azure-mgmt-web', mgmt('web', 'WebSiteManagementClient', r'^(web_apps|app_service_plans)$'), **SETTINGS),
    'azure.container-instances': py('azure-mgmt-containerinstance', mgmt('containerinstance',
                                    'ContainerInstanceManagementClient'), **SETTINGS),
    'aws.lambda': aws('lambda', **CONTROL, run=[r'lambda\.(Invoke|InvokeAsync|InvokeWithResponseStream)$', r'lambda\..*DurableExecution'],
                      note='handler shape lambda_handler(event, context)'),
    'gcp.cloud-run-functions': py('functions-framework, google-cloud-functions',
                                  funcs('functions-framework', 'functions_framework', r'^(http|cloud_event|typed)$')
                                  + gcp('functions', 'functions_v2', 'FunctionServiceClient'),
                                  **CONTROL, run=[r'^functions_framework\.'], note='handler decorators are the run-time part'),
    'azure.functions': py('azure-functions', cls('azure-functions', 'azure.functions', 'FunctionApp'),
                          note='programming model: trigger and binding decorators, not calls'),
    'aws.batch': aws('batch', run=[r'batch\.(SubmitJob|SubmitServiceJob|CancelJob|TerminateJob|TerminateServiceJob|DescribeJobs|ListJobs)$'],
                     default='management'),
    'gcp.batch': py('google-cloud-batch', gcp('batch', 'batch_v1', 'BatchServiceClient'),
                    run=[r'\.(create|delete|cancel|get|list)_(job|task)s?$'], default='management'),
    'azure.batch': py('azure-batch', cls('azure-batch', 'azure.batch', 'BatchClient'), default='management',
                      run=[r'_(task|job)s?($|_)(?!schedule)', r'(create|delete|get|list|terminate|replace|update)_(job|task)',
                           r'_node_file|_task_file']),
    'aws.eventbridge-scheduler': aws('scheduler', data=['schedule']),
    'gcp.cloud-scheduler': py('google-cloud-scheduler', gcp('scheduler', 'scheduler_v1', 'CloudSchedulerClient'),
                              data=['schedule']),
    'aws.step-functions': aws('stepfunctions', data=['syncexecution', 'executionhistory', 'history'],
                              run=[r'(SendTask\w+|GetActivityTask|StartExecution|RedriveExecution)$'],
                              manage=[r'StateMachine(Alias|Version)']),
    'gcp.workflows': py('google-cloud-workflows', gcp('workflows', 'workflows_v1', 'WorkflowsClient')
                        + gcp('workflows', 'workflows.executions_v1', 'ExecutionsClient')),
    'azure.logic-apps': py('azure-mgmt-logic', mgmt('logic', 'LogicManagementClient', r'^workflow'), **CONTROL,
                           run=[r'workflow_triggers\.(run|list_callback_url)', r'workflow_runs?\.',
                                r'workflow_run_(actions|operations)\.(get|list)']),

    # --- data
    'aws.rds': oss(PG, 'sql', 'also MySQL engines (PyMySQL)'),
    'aws.aurora': oss(PG, 'sql', 'also the MySQL edition (PyMySQL)'),
    'aws.aurora-dsql': oss(PG, 'sql'),
    'gcp.cloud-sql': oss(PG, 'sql', 'also MySQL and SQL Server engines'),
    'gcp.alloydb': oss(PG, 'sql'),
    'gcp.spanner': py('google-cloud-spanner', gcp('spanner', 'spanner', 'Client')
                      + cls('google-cloud-spanner', 'google.cloud.spanner_v1.instance', 'Instance')
                      + cls('google-cloud-spanner', 'google.cloud.spanner_v1.database', 'Database')
                      + cls('google-cloud-spanner', 'google.cloud.spanner_v1.snapshot', 'Snapshot')
                      + cls('google-cloud-spanner', 'google.cloud.spanner_v1.transaction', 'Transaction')
                      + cls('google-cloud-spanner', 'google.cloud.spanner_v1.batch', 'Batch'), katta='sql',
                      run=[r'^(Snapshot|Transaction|Batch)\.', r'Database\.(snapshot|batch|transaction|run_in_transaction|execute_)'],
                      manage=[r'^(Client|Instance)\.', r'Database\.(create|drop|update_ddl|restore|reload|exists)']),
    'azure.sql-database': oss('pyodbc (SQL Server)', 'sql'),
    'azure.sql-managed-instance': oss('pyodbc (SQL Server)', 'sql'),
    'azure.database-postgresql': oss(PG, 'sql'),
    'azure.database-mysql': oss('PyMySQL', 'sql'),
    'aws.dynamodb': aws('dynamodb', 'dynamodbstreams', katta='kv', data=['sharditerator'],
                        run=[r'dynamodbstreams\.(GetRecords|GetShardIterator|DescribeStream|ListStreams)$'],
                        manage=[r'(ContributorInsights|Exports?$|Imports?$|KinesisStreamingDestination|TimeToLive)']),
    'azure.table-storage': py('azure-data-tables', cls('azure-data-tables', 'azure.data.tables', 'TableServiceClient',
                              'TableClient'), katta='kv', run=[r'\.(create_entity|submit_transaction|query_)']),
    'aws.documentdb': oss('pymongo', 'docs'),
    'gcp.firestore': py('google-cloud-firestore', gcp('firestore', 'firestore', 'Client', 'CollectionReference',
                        'DocumentReference', 'Query', 'CollectionGroup', 'WriteBatch', 'Transaction'), katta='docs',
                        data=['collection']),
    'azure.cosmos-db': py('azure-cosmos', cls('azure-cosmos', 'azure.cosmos', 'CosmosClient', 'DatabaseProxy',
                          'ContainerProxy', 'ScriptsProxy', 'UserProxy'), katta='docs',
                          run=[r'(execute_item_batch|execute_stored_procedure|query_items|read_all_items|\.get_\w+_client)'],
                          manage=[r'(get_throughput|read_offer)$']),
    'aws.keyspaces': oss('cassandra-driver', 'cql'),
    'gcp.bigtable': py('google-cloud-bigtable', gcp('bigtable', 'bigtable', 'Client')
                       + cls('google-cloud-bigtable', 'google.cloud.bigtable.instance', 'Instance')
                       + cls('google-cloud-bigtable', 'google.cloud.bigtable.table', 'Table')
                       + cls('google-cloud-bigtable', 'google.cloud.bigtable.row', 'DirectRow', 'ConditionalRow', 'AppendRow')
                       + cls('google-cloud-bigtable', 'google.cloud.bigtable.data', 'BigtableDataClient', 'Table'),
                       katta='cql', data=['cell', 'familycell', 'modifyrow'],
                       run=[r'Row\.(delete|set|append|increment|commit)', r'Table\.(read|mutate|bulk_mutate|sample|check_and|yield|append_row|drop_by)'],
                       manage=[r'^(Client|Instance)\.', r'Table\.(create|delete|exists|list_column|column_family|get_cluster|truncate|set_iam|get_iam|backup|restore)']),
    'azure.managed-instance-cassandra': oss('cassandra-driver', 'cql'),
    'aws.neptune': aws('neptunedata', data=['gremlinquery', 'opencypherquery', 'sparql'], manage=[r'(\.\w*ML|FastReset|Statistics$)'],
                       note='graph queries; drivers gremlinpython or neo4j also used'),
    'gcp.spanner-graph': py('google-cloud-spanner', cls('google-cloud-spanner', 'google.cloud.spanner_v1.database', 'Database')
                            + cls('google-cloud-spanner', 'google.cloud.spanner_v1.snapshot', 'Snapshot'),
                            run=[r'^Snapshot\.', r'Database\.(snapshot|batch|transaction|run_in_transaction|execute_)'],
                            manage=[r'Database\.(create|drop|update_ddl|restore|reload|exists)'], note='GQL through the Spanner client'),
    'aws.timestream': oss('influxdb3-python', '', 'Timestream for InfluxDB speaks the InfluxDB API'),
    'azure.data-explorer': py('azure-kusto-data, azure-kusto-ingest',
                              cls('azure-kusto-data', 'azure.kusto.data', 'KustoClient')
                              + cls('azure-kusto-ingest', 'azure.kusto.ingest', 'QueuedIngestClient', 'KustoStreamingIngestClient')),
    'aws.opensearch-service': oss('opensearch-py', 'search'),
    'gcp.agent-search': py('google-cloud-discoveryengine', gcp('discoveryengine', 'discoveryengine_v1', 'SearchServiceClient',
                           'ConversationalSearchServiceClient', 'CompletionServiceClient', 'RecommendationServiceClient',
                           'UserEventServiceClient', 'DocumentServiceClient', 'DataStoreServiceClient', 'EngineServiceClient'),
                           katta='search', data=['userevent', 'document'],
                           manage=[r'^(DataStore|Engine)ServiceClient\.']),
    'azure.ai-search': py('azure-search-documents', cls('azure-search-documents', 'azure.search.documents', 'SearchClient')
                          + cls('azure-search-documents', 'azure.search.documents.indexes', 'SearchIndexClient', 'SearchIndexerClient'),
                          katta='search', manage=[r'^SearchIndex(er)?Client\.(?!analyze_text)']),
    'aws.s3-vectors': aws('s3vectors'),
    'gcp.vector-search': py('google-cloud-aiplatform', gcp('aiplatform', 'aiplatform_v1', 'MatchServiceClient',
                            'IndexServiceClient', 'IndexEndpointServiceClient'),
                            run=[r'^MatchServiceClient\.', r'(upsert|remove)_datapoints'],
                            manage=[r'^Index(Endpoint)?ServiceClient\.(?!(upsert|remove)_datapoints)']),
    'aws.elasticache': oss('redis', 'redis', 'Valkey and Redis OSS; Memcached engine uses pymemcache'),
    'aws.memorydb': oss('redis', 'redis'),
    'gcp.memorystore': oss('redis', 'redis'),
    'azure.managed-redis': oss('redis', 'redis'),
    'aws.s3': aws('s3', katta='blob', data=['part'], run=[r's3\.(HeadBucket|ListBuckets|GetBucketLocation)$'],
                  manage=[r's3\.(Get|Put|Delete)Bucket(?!Location)']),
    'gcp.cloud-storage': py('google-cloud-storage', gcp('storage', 'storage', 'Client', 'Bucket', 'Blob'), katta='blob',
                            manage=[r'Bucket\.(lock_retention_policy|get_notification|list_notifications|notification)$', r'\.make_(public|private)$'],
                            run=[r'(Client|Bucket)\.(get_blob|list_blobs|delete_blobs?|copy_blob|move_blob|rename_blob|download_blob_to_file)$',
                                 r'generate_(signed_url|signed_post_policy|upload_policy)', r'Client\.(bucket|batch)$', r'Bucket\.blob$']),
    'azure.blob-storage': py('azure-storage-blob', cls('azure-storage-blob', 'azure.storage.blob', 'BlobServiceClient',
                             'ContainerClient', 'BlobClient', 'BlobLeaseClient'), katta='blob',
                             data=['block', 'page', 'appendblock', 'pageblob', 'appendblob', 'blocklist'],
                             run=[r'\.(get_blob_client|get_container_client|upload_|download_|list_blobs|walk_blobs|find_blobs)',
                                  r'^BlobLeaseClient\.',
                                  # WHY by name: copy, snapshot, tags and headers are per-blob data an application
                                  # changes while serving, though their verbs read as configuration
                                  r'^BlobClient\.(start_copy_from_url|abort_copy|create_snapshot|get_blob_tags|set_blob_tags|set_http_headers)$',
                                  r'^ContainerClient\.exists$']),
    'aws.efs': aws('efs', **SETTINGS, note='code uses ordinary file calls (open, os)'),
    'aws.fsx': aws('fsx', **SETTINGS, note='code uses ordinary file calls (open, os)'),
    'gcp.filestore': py('google-cloud-filestore', gcp('filestore', 'filestore_v1', 'CloudFilestoreManagerClient'), **SETTINGS,
                        note='code uses ordinary file calls (open, os)'),
    'azure.files': py('azure-storage-file-share', cls('azure-storage-file-share', 'azure.storage.fileshare',
                      'ShareServiceClient', 'ShareClient', 'ShareDirectoryClient', 'ShareFileClient', 'ShareLeaseClient'),
                      data=['range', 'subdirectory', 'handle'],
                      run=[r'\.(upload_|download_|get_\w+_client|clear_range)', r'^ShareLeaseClient\.']),
    'azure.netapp-files': py('azure-mgmt-netapp', mgmt('netapp', 'NetAppManagementClient'), **SETTINGS,
                             note='code uses ordinary file calls (open, os)'),
    'aws.redshift': aws('redshift-data', 'redshift', run=[r'^redshift-data\.'], default='management',
                        note='SQL also through psycopg (katta sql)'),
    'aws.athena': aws('athena', **CONTROL, run=[r'(Query(Execution|Executions|Results|ResultsStream|RuntimeStatistics)$|CalculationExecution)',
                                              r'athena\.(StartSession|GetSession|GetSessionStatus|TerminateSession)$']),
    'gcp.bigquery': py('google-cloud-bigquery', gcp('bigquery', 'bigquery', 'Client'), data=['row', 'queryandwait'],
                       run=[r'Client\.(query|query_and_wait|insert_rows\w*|load_table_\w+|extract_table|copy_table|get_job|list_jobs|cancel_job|list_rows|list_partitions)$']),
    'azure.synapse-analytics': oss('pyodbc (SQL Server)', 'sql', 'dedicated and serverless SQL pools'),
    'aws.glue': aws('glue', **CONTROL, run=[r'(StartJobRun|GetJobRuns?|BatchStopJobRun|StartWorkflowRun|StartCrawler|StartTrigger)$',
                                           r'glue\.(GetTables?|GetPartitions?|BatchGetPartition|BatchCreatePartition|CreatePartition)$']),
    'aws.emr': aws('emr', **CONTROL, run=[r'(AddJobFlowSteps|DescribeStep|ListSteps|RunJobFlow|CancelSteps)$']),
    'aws.data-firehose': aws('firehose'),
    'aws.managed-flink': aws('kinesisanalyticsv2', **CONTROL),
    'aws.mwaa': aws('mwaa', **CONTROL, run=[r'(InvokeRestApi|CreateCliToken|CreateWebLoginToken)$']),
    'gcp.dataflow': py('google-cloud-dataflow-client', gcp('dataflow-client', 'dataflow_v1beta3', 'JobsV1Beta3Client',
                       'TemplatesServiceClient', 'FlexTemplatesServiceClient'), **CONTROL,
                       run=[r'(launch_|create_job_from_template|\.get_job|list_jobs)']),
    'gcp.dataproc': py('google-cloud-dataproc', gcp('dataproc', 'dataproc_v1', 'ClusterControllerClient', 'JobControllerClient',
                       'BatchControllerClient', 'WorkflowTemplateServiceClient'), **CONTROL,
                       run=[r'(submit_job|get_job|list_jobs|cancel_job|create_batch|get_batch|instantiate_)']),
    'gcp.cloud-composer': py('google-cloud-orchestration-airflow', cls('google-cloud-orchestration-airflow',
                             'google.cloud.orchestration.airflow.service_v1', 'EnvironmentsClient'), **CONTROL,
                             run=[r'execute_airflow_command|poll_airflow_command']),
    'gcp.datastream': py('google-cloud-datastream', gcp('datastream', 'datastream_v1', 'DatastreamClient'), **CONTROL),
    'gcp.data-fusion': py('google-cloud-data-fusion', gcp('data-fusion', 'data_fusion_v1', 'DataFusionClient'), **SETTINGS),
    'azure.data-factory': py('azure-mgmt-datafactory', mgmt('datafactory', 'DataFactoryManagementClient'), **CONTROL,
                             run=[r'pipelines\.create_run', r'(pipeline_runs|activity_runs|trigger_runs)\.']),
    'azure.databricks': py('databricks-sdk', cls('databricks-sdk', 'databricks.sdk.service.jobs', 'JobsAPI')
                           + cls('databricks-sdk', 'databricks.sdk.service.sql', 'StatementExecutionAPI')
                           + cls('databricks-sdk', 'databricks.sdk.service.files', 'FilesAPI')
                           + cls('databricks-sdk', 'databricks.sdk.service.compute', 'ClustersAPI')
                           + cls('databricks-sdk', 'databricks.sdk.service.pipelines', 'PipelinesAPI'), **CONTROL,
                           run=[r'JobsAPI\.(run_now|submit|cancel_run|get_run|list_runs|get_run_output)', r'^StatementExecutionAPI\.',
                                r'^FilesAPI\.', r'PipelinesAPI\.start_update']),
    'azure.stream-analytics': py('azure-mgmt-streamanalytics', mgmt('streamanalytics', 'StreamAnalyticsManagementClient'), **SETTINGS),

    # --- messaging
    'aws.sqs': aws('sqs', katta='queue', data=['messagevisibility'], run=[r'sqs\.(PurgeQueue|GetQueueUrl|ChangeMessageVisibility\w*)$',
                   r'sqs\.GetQueueAttributes$']),
    'aws.mq': oss('pika (RabbitMQ) or stomp.py (ActiveMQ)', 'queue'),
    'gcp.cloud-tasks': py('google-cloud-tasks', gcp('tasks', 'tasks_v2', 'CloudTasksClient'), katta='queue'),
    'azure.queue-storage': py('azure-storage-queue', cls('azure-storage-queue', 'azure.storage.queue', 'QueueServiceClient',
                              'QueueClient'), katta='queue', run=[r'\.(get_queue_client|clear_messages|get_queue_properties)$']),
    'azure.service-bus': py('azure-servicebus', cls('azure-servicebus', 'azure.servicebus', 'ServiceBusClient',
                            'ServiceBusSender', 'ServiceBusReceiver', 'ServiceBusSession')
                            + cls('azure-servicebus', 'azure.servicebus.management', 'ServiceBusAdministrationClient'),
                            katta='queue', run=[r'^ServiceBus(Client|Sender|Receiver|Session)\.'],
                            manage=[r'^ServiceBusAdministrationClient\.']),
    'aws.kinesis-data-streams': aws('kinesis', katta='stream', data=['sharditerator', 'shard'], manage=[r'(MergeShards|SplitShard)$']),
    'aws.msk': oss('kafka-python or confluent-kafka', 'stream'),
    'gcp.managed-kafka': oss('confluent-kafka', 'stream'),
    'azure.event-hubs': py('azure-eventhub', cls('azure-eventhub', 'azure.eventhub', 'EventHubProducerClient',
                           'EventHubConsumerClient'), katta='stream', run=[r'\.get_(eventhub|partition)_']),
    'aws.sns': aws('sns', katta='topic', data=['platformendpoint', 'endpoint', 'subscription', 'smssandboxphonenumber'],
                   run=[r'sns\.(Publish\w*|Subscribe|Unsubscribe|ConfirmSubscription|ListSubscriptionsByTopic)$'],
                   manage=[r'(SMSSandbox|SMSAttributes|PlatformApplicationAttributes|OriginationNumbers)']),
    'aws.eventbridge': aws('events', katta='topic', **CONTROL, run=[r'events\.(PutEvents|PutPartnerEvents|TestEventPattern)$']),
    'gcp.pubsub': py('google-cloud-pubsub', gcp('pubsub', 'pubsub_v1', 'PublisherClient', 'SubscriberClient'), katta='topic',
                     run=[r'\.(publish|pull|streaming_pull|acknowledge|modify_ack_deadline|subscribe|seek|topic_path|subscription_path)$']),
    'gcp.eventarc': py('google-cloud-eventarc, google-cloud-eventarc-publishing',
                       gcp('eventarc', 'eventarc_v1', 'EventarcClient')
                       + gcp('eventarc-publishing', 'eventarc_publishing_v1', 'PublisherClient'),
                       katta='topic', manage=[r'^EventarcClient\.'], run=[r'^PublisherClient\.publish']),
    'azure.event-grid': py('azure-eventgrid', cls('azure-eventgrid', 'azure.eventgrid', 'EventGridPublisherClient',
                           'EventGridConsumerClient'), katta='topic',
                           # WHY: they settle a received event, which the verb rule reads as configuration
                           run=[r'^EventGridConsumerClient\.(release|reject)$']),
    'aws.ses': aws('sesv2', 'ses', default='management',
                   run=[r'\.(Send\w*Email\w*|SendCustomVerificationEmail|GetMessageInsights|(Put|Get|Delete|List)SuppressedDestinations?|(Create|Update|Delete|Get|List)Contacts?)$',
                        r'\.(VerifyEmailIdentity|GetSendQuota|GetSendStatistics|TestRenderEmailTemplate|TestRenderTemplate)$']),
    'aws.end-user-messaging': aws('pinpoint-sms-voice-v2', 'socialmessaging', 'pinpoint', default='management',
                                  run=[r'\.(Send\w+|PutMessageFeedback|PhoneNumberValidate|PutEvents|(Update|Get|Delete)Endpoint|UpdateEndpointsBatch|VerifyOTPMessage|(Get|Delete|Post)WhatsAppMessageMedia)$']),
    'gcp.firebase-cloud-messaging': py('firebase-admin', funcs('firebase-admin', 'firebase_admin.messaging',
                                       r'^(send|subscribe|unsubscribe)')),
    'azure.notification-hubs': py('azure-mgmt-notificationhubs', mgmt('notificationhubs', 'NotificationHubsManagementClient'),
                                  no_package=True, **CONTROL, note='sending has no official Python client (REST); list is management only'),
    'azure.communication-services': py('azure-communication-email, -sms, -chat, -identity',
                                       cls('azure-communication-email', 'azure.communication.email', 'EmailClient')
                                       + cls('azure-communication-sms', 'azure.communication.sms', 'SmsClient')
                                       + cls('azure-communication-chat', 'azure.communication.chat', 'ChatClient', 'ChatThreadClient')
                                       + cls('azure-communication-identity', 'azure.communication.identity', 'CommunicationIdentityClient'),
                                       data=['user', 'thread', 'participant', 'chatthread']),
    'aws.appsync': aws('appsync', **CONTROL,
                       note='clients publish and subscribe over GraphQL HTTP and WebSocket, no SDK operation for it'),
    'azure.web-pubsub': py('azure-messaging-webpubsubservice', cls('azure-messaging-webpubsubservice',
                           'azure.messaging.webpubsubservice', 'WebPubSubServiceClient'),
                           run=[r'\.(send_|add_|remove_|close_|has_permission|grant_permission|revoke_permission|check_permission|connection_exists|group_exists|user_exists|list_connections|get_client_access_token)']),
    'azure.signalr-service': py('azure-mgmt-signalr', mgmt('signalr', 'SignalRManagementClient'), no_package=True, **CONTROL,
                                note='no data-plane Python client (REST); list is management only'),

    # --- security (users, secrets and keys are this service's data)
    'aws.cognito': aws('cognito-idp', 'cognito-identity', data=['user', 'group', 'device', 'identity', 'password', 'softwaretoken', 'attribute', 'userattribute', 'mfapreference'],
                       manage=[r'UserPool(?!.*User)|IdentityPool(Roles)?$|ResourceServer|IdentityProvider|UserImportJob|ManagedLoginBranding|UICustomization|Terms$',
                               r'(SetRiskConfiguration|SetUserPoolMfaConfig|AddCustomAttributes|PointInTimeRecovery)'],
                       run=[r'(InitiateAuth|RespondToAuthChallenge|SignUp|ConfirmSignUp|ForgotPassword|ConfirmForgotPassword|GlobalSignOut|RevokeToken|GetId|GetCredentialsForIdentity|GetOpenIdToken\w*|VerifyUserAttribute|UserGlobalSignOut|AdminListGroupsForUser|ListUsersInGroup|AdminAddUserToGroup|AdminRemoveUserFromGroup)$']),
    'aws.iam': aws('iam', 'sts', default='management', run=[r'^sts\.', r'iam\.(SimulatePrincipalPolicy|SimulateCustomPolicy|GetUser|ListUsers|ListGroupsForUser)$'],
                   note='application code assumes roles (sts); iam itself is set-up'),
    'gcp.identity-platform': py('firebase-admin', funcs('firebase-admin', 'firebase_admin.auth'), data=['user', 'idtoken', 'sessioncookie', 'customtoken', 'claim', 'customuserclaim', 'link'],
                                manage=[r'provider_config|_configs?$']),
    'gcp.firebase-authentication': py('firebase-admin', funcs('firebase-admin', 'firebase_admin.auth'), data=['user', 'idtoken', 'sessioncookie', 'customtoken', 'claim', 'customuserclaim', 'link'],
                                      manage=[r'provider_config|_configs?$']),
    'azure.entra-id': py('msal, azure-identity', cls('msal', 'msal', 'PublicClientApplication', 'ConfidentialClientApplication', 'ManagedIdentityClient')
                         + cls('azure-identity', 'azure.identity', 'DefaultAzureCredential', 'ManagedIdentityCredential', 'ClientSecretCredential'),
                         run=[r'.'], note='token calls only; directory changes go through Microsoft Graph (msgraph-sdk, not listed)'),
    'azure.entra-external-id': py('msal', cls('msal', 'msal', 'PublicClientApplication', 'ConfidentialClientApplication'), run=[r'.']),
    'aws.secrets-manager': aws('secretsmanager', data=['secret', 'secretvalue', 'randompassword', 'secretversionstage', 'secretversionid'],
                               manage=[r'ReplicateSecretToRegions|ResourcePolicy']),
    'aws.kms': aws('kms', data=['datakeypair', 'datakeywithoutplaintext', 'datakeypairwithoutplaintext', 'sharedsecret', 'publickey'],
                   run=[r'kms\.(Encrypt|Decrypt|ReEncrypt|Sign|Verify|GenerateMac|VerifyMac|GenerateDataKey\w*|GenerateRandom|GetPublicKey|DeriveSharedSecret)$'],
                   manage=[r'kms\.(?!(Encrypt|Decrypt|ReEncrypt|Sign|Verify|GenerateMac|VerifyMac|GenerateDataKey\w*|GenerateRandom|GetPublicKey|DeriveSharedSecret|DescribeKey)$)']),
    'gcp.secret-manager': py('google-cloud-secret-manager', gcp('secret-manager', 'secretmanager', 'SecretManagerServiceClient'),
                             data=['secret', 'secretversion', 'version']),
    'gcp.cloud-kms': py('google-cloud-kms', gcp('kms', 'kms', 'KeyManagementServiceClient'), default='management',
                        run=[r'\.(encrypt|decrypt|raw_encrypt|raw_decrypt|asymmetric_sign|asymmetric_decrypt|mac_sign|mac_verify|generate_random_bytes|decapsulate|get_public_key)$']),
    'azure.key-vault': py('azure-keyvault-secrets, -keys, -certificates',
                          cls('azure-keyvault-secrets', 'azure.keyvault.secrets', 'SecretClient')
                          + cls('azure-keyvault-keys', 'azure.keyvault.keys', 'KeyClient')
                          + cls('azure-keyvault-keys', 'azure.keyvault.keys.crypto', 'CryptographyClient')
                          + cls('azure-keyvault-certificates', 'azure.keyvault.certificates', 'CertificateClient'),
                          data=['secret', 'deletedsecret', 'secretversion'],
                          run=[r'^CryptographyClient\.', r'SecretClient\.(set|get|list|begin_delete|update_secret)', r'KeyClient\.(get_key$|get_cryptography_client|get_random_bytes)',
                               r'CertificateClient\.get_certificate$'],
                          manage=[r'^(Key|Certificate)Client\.', r'SecretClient\.(backup|restore)_']),

    # --- operations
    'aws.cloudwatch': aws('cloudwatch', 'logs', **CONTROL,
                          run=[r'cloudwatch\.(PutMetricData|GetMetricData|GetMetricStatistics|ListMetrics|SetAlarmState)$',
                               r'logs\.(PutLogEvents|GetLogEvents|FilterLogEvents|StartQuery|GetQueryResults|StopQuery|CreateLogStream|DescribeLogStreams|DescribeLogGroups|StartLiveTail|GetLogRecord|GetLogGroupFields)$']),
    'aws.x-ray': aws('xray', data=['tracesegment', 'telemetryrecord', 'tracesummary', 'servicegraph', 'tracegraph'],
                     run=[r'xray\.(PutTraceSegments|PutTelemetryRecords|GetSamplingRules|GetSamplingTargets|BatchGetTraces)$'],
                     manage=[r'xray\.(GetGroups?|GetTraceSegmentDestination)$']),
    'aws.cloudtrail': aws('cloudtrail', 'cloudtrail-data', default='management',
                          run=[r'(PutAuditEvents|LookupEvents|StartQuery|GetQueryResults|CancelQuery|DescribeQuery)$']),
    'aws.managed-grafana': aws('grafana', **SETTINGS),
    'aws.managed-prometheus': aws('amp', **CONTROL, note='metrics are written and queried with the Prometheus HTTP API'),
    'gcp.cloud-monitoring': py('google-cloud-monitoring', gcp('monitoring', 'monitoring_v3', 'MetricServiceClient', 'QueryServiceClient',
                               'AlertPolicyServiceClient', 'NotificationChannelServiceClient', 'UptimeCheckServiceClient', 'SnoozeServiceClient'),
                               default='management', run=[r'\.(create_time_series|create_service_time_series|list_time_series|query_time_series)$']),
    'gcp.cloud-logging': py('google-cloud-logging', gcp('logging', 'logging', 'Client', 'Logger'),
                            run=[r'(Logger\.|Client\.(logger|list_entries|setup_logging|get_default_handler))'], manage=[r'(sink|metric)|Logger\.delete']),
    'gcp.cloud-trace': py('google-cloud-trace', gcp('trace', 'trace_v2', 'TraceServiceClient') + gcp('trace', 'trace_v1', 'TraceServiceClient')),
    'azure.monitor': py('azure-monitor-query, azure-monitor-ingestion', cls('azure-monitor-query', 'azure.monitor.query', 'LogsQueryClient')
                        + cls('azure-monitor-ingestion', 'azure.monitor.ingestion', 'LogsIngestionClient')),
    'azure.application-insights': py('azure-monitor-opentelemetry', funcs('azure-monitor-opentelemetry', 'azure.monitor.opentelemetry', r'^configure'),
                                     run=[r'.'], note='telemetry is then sent through the OpenTelemetry API'),
    'azure.managed-grafana': py('azure-mgmt-dashboard', mgmt('dashboard', 'DashboardManagementClient'), **SETTINGS),

    # --- AI
    'aws.bedrock': aws('bedrock-runtime', 'bedrock-agent-runtime', 'bedrock', 'bedrock-agent',
                       run=[r'^bedrock(-agent)?-runtime\.'], manage=[r'^bedrock(-agent)?\.(?!(IngestKnowledgeBaseDocuments|GetPrompt|GetFoundationModel|ListFoundationModels)$)']),
    'aws.sagemaker-ai': aws('sagemaker-runtime', 'sagemaker-featurestore-runtime', 'sagemaker',
                            run=[r'^sagemaker-(featurestore-)?runtime\.'], manage=[r'^sagemaker\.']),
    'gcp.gemini-enterprise-agent-platform': py('google-genai, google-cloud-aiplatform',
                       cls('google-genai', 'google.genai.models', 'Models') + cls('google-genai', 'google.genai.chats', 'Chats', 'Chat')
                       + cls('google-genai', 'google.genai.files', 'Files') + cls('google-genai', 'google.genai.caches', 'Caches')
                       + cls('google-genai', 'google.genai.batches', 'Batches') + cls('google-genai', 'google.genai.tunings', 'Tunings')
                       + gcp('aiplatform', 'aiplatform_v1', 'PredictionServiceClient'),
                       data=['cache', 'cachedcontent', 'content', 'token', 'chat'], manage=[r'^Tunings\.|^Models\.(update|delete)$']),
    'azure.foundry': py('azure-ai-inference, azure-ai-projects', cls('azure-ai-inference', 'azure.ai.inference', 'ChatCompletionsClient', 'EmbeddingsClient', 'ImageEmbeddingsClient')
                        + groups('azure-ai-projects', 'azure.ai.projects', 'AIProjectClient'),
                        **CONTROL, run=[r'^(ChatCompletions|Embeddings|ImageEmbeddings)Client\.', r'\.get_openai_client',
                                       r'memory_stores\.\w*(search|update)_memories', r'agents\.\w*session']),
    'azure.machine-learning': py('azure-ai-ml', funcs('azure-ai-ml', 'azure.ai.ml.operations', r'Operations$'), **CONTROL,
                                 run=[r'(Online|Batch)EndpointOperations\.invoke', r'JobOperations\.(create_or_update|get|list|cancel|stream|download)']),
}
