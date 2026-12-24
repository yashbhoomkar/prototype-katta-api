"""boto3's `athena` and `redshift-data` clients over the data warehouse parts. A workgroup, cluster or database that is
a part's name picks that part; with one warehouse on the canvas every name means it.

A query is the SELECT `warehouse("name")` runs (parts/warehouse.py), started and then asked for: it is RUNNING for the
time its scan takes (parts/warehouse_native.py). Rows are loaded with `load_rows` of katta. Behaviour follows the Amazon
Athena and Redshift Data API References (docs.aws.amazon.com), read 2026-12-24.
"""

import re

from ...parts import warehouse_native  # noqa: F401  (adds what only boto3 calls to the part)
from . import managed

_DECLARED = "a warehouse is the warehouse part and its tables are its file (.sql)"
_TEXT = re.compile(r"('(?:[^']|'')*')")
_NAMED = re.compile(r"(?<![:\w]):([A-Za-z_]\w*)")


def _outside_text(sql, change):
    """`change` applied to the statement outside its quoted text."""
    return "".join(piece if i % 2 else change(piece) for i, piece in enumerate(_TEXT.split(sql)))


def _literal(text):
    """An Athena execution parameter, which is written as an SQL literal."""
    if len(text) > 1 and text[0] == text[-1] == "'":
        return text[1:-1].replace("''", "'")
    try:
        return int(text)
    except ValueError:
        pass
    try:
        return float(text)
    except ValueError:
        return text


def _road(world, noun, code):
    find, parts, call = managed.road(world, "data-warehouse", noun, "warehouse", managed.named_or_only)

    def part_for(names, op):
        for name in names:
            found = find(name) if name else None
            if found is not None:
                return found[0]
        if not any(names) and len(parts()) == 1:
            return parts()[0]
        raise managed.error(code, f"name your warehouse part: none is called {', '.join(filter(None, names))}", op)

    # Why by asking each: a query id names no warehouse
    def asked(op, query_id):
        for part in parts():
            reply = call(part, op, (query_id,))
            if reply is not None and reply.get("state", "") is not None:
                return reply
        return None

    return part_for, call, asked


def athena(world):
    """The Athena service of one world."""
    part_for, call, asked = _road(world, "workgroup", "InvalidRequestException")

    def bad(message, op):
        return managed.error("InvalidRequestException", message, op)

    def start_query_execution(client, params):
        database = (params.get("QueryExecutionContext") or {}).get("Database")
        part = part_for((params.get("WorkGroup"), database), "StartQueryExecution")
        query, values = params["QueryString"], params.get("ExecutionParameters")
        if values:
            # Why `%` doubled first, text in quotes too: with parameters the whole statement is a format string
            query = _outside_text(query.replace("%", "%%"), lambda s: s.replace("?", "%s"))
            values = [_literal(v) for v in values]
        return {"QueryExecutionId": call(part, "query_start", (query, values or None))["id"]}

    def status(query_id, op):
        found = asked("query_status", query_id)
        if found is None:
            raise bad(f"QueryExecution {query_id} was not found", op)
        return found

    def described(query_id, facts):
        state = {"State": facts["state"], "SubmissionDateTime": facts["submitted"]}
        if "completed" in facts:
            state["CompletionDateTime"] = facts["completed"]
        if facts["state"] == "FAILED":
            state["StateChangeReason"] = facts["error"]
        return {"QueryExecutionId": query_id, "Query": facts["query"], "StatementType": "DML", "Status": state,
                "Statistics": {"DataScannedInBytes": facts["bytes"], "TotalExecutionTimeInMillis": facts["ms"]},
                "WorkGroup": "primary"}

    def get_query_execution(client, params):
        query_id = params["QueryExecutionId"]
        return {"QueryExecution": described(query_id, status(query_id, "GetQueryExecution"))}

    def batch_get_query_execution(client, params):
        found, missing = [], []
        for query_id in params["QueryExecutionIds"]:
            facts = asked("query_status", query_id)
            if facts is None:
                missing.append({"QueryExecutionId": query_id, "ErrorCode": "NOT_FOUND"})
            else:
                found.append(described(query_id, facts))
        return {"QueryExecutions": found, "UnprocessedQueryExecutionIds": missing}

    def get_query_results(client, params):
        query_id = params["QueryExecutionId"]
        found = asked("query_results", query_id)
        if found is None:
            raise bad(f"QueryExecution {query_id} was not found", "GetQueryResults")
        if found["state"] != "SUCCEEDED":
            raise bad(f"Query has not yet finished or did not succeed. Current state: {found['state']}",
                      "GetQueryResults")
        columns = found["columns"]
        # Why the header first: the service's first row is the column names, on the first page only
        rows = [{"Data": [{"VarCharValue": c} for c in columns]}]
        rows += [{"Data": [{} if r[c] is None else {"VarCharValue": str(r[c]).lower() if isinstance(r[c], bool)
                                                    else str(r[c])} for c in columns]} for r in found["rows"]]
        start, most = int(params.get("NextToken") or 0), params.get("MaxResults") or 1000
        out = {"ResultSet": {"Rows": rows[start:start + most],
                             "ResultSetMetadata": {"ColumnInfo": [{"Name": c, "Label": c, "Type": "varchar"}
                                                                  for c in columns]}}, "UpdateCount": 0}
        if start + most < len(rows):
            out["NextToken"] = str(start + most)
        return out

    def stop_query_execution(client, params):
        if asked("query_stop", params["QueryExecutionId"]) is None:
            raise bad("QueryExecution was not found", "StopQueryExecution")
        return {}

    handlers = {"start_query_execution": start_query_execution, "get_query_execution": get_query_execution,
                "batch_get_query_execution": batch_get_query_execution, "get_query_results": get_query_results,
                "stop_query_execution": stop_query_execution}
    return managed.service("athena", handlers, "in the warehouse's file (.sql)",
                           why="Spark sessions, calculations, query history and runtime statistics are not simulated")


def redshift_data(world):
    """The Redshift Data API service of one world."""
    part_for, call, asked = _road(world, "cluster", "ResourceNotFoundException")

    def execute_statement(client, params):
        names = (params.get("ClusterIdentifier"), params.get("WorkgroupName"), params.get("Database"))
        part = part_for(names, "ExecuteStatement")
        sql, values = params["Sql"], params.get("Parameters")
        if values:
            # Why `%` doubled first, as for Athena: `LIKE 'a%'` and `a % b` are not placeholders
            sql = _outside_text(sql.replace("%", "%%"), lambda s: _NAMED.sub(r"%(\1)s", s))
            values = {p["name"]: _literal(p["value"]) for p in values}
        query_id = call(part, "query_start", (sql, values or None))["id"]
        return {"Id": query_id, "Database": params.get("Database") or part}

    def status(query_id, op):
        found = asked("query_status", query_id)
        if found is None:
            raise managed.error("ResourceNotFoundException", f"Query {query_id} does not exist.", op)
        return found

    def describe_statement(client, params):
        facts = status(params["Id"], "DescribeStatement")
        state = {"RUNNING": "STARTED", "SUCCEEDED": "FINISHED", "CANCELLED": "ABORTED"}.get(facts["state"], "FAILED")
        out = {"Id": params["Id"], "Status": state, "QueryString": facts["query"], "HasResultSet": state == "FINISHED",
               "ResultRows": facts["rows"] if state == "FINISHED" else -1, "Duration": facts["ms"] * 1_000_000,
               "CreatedAt": facts["submitted"], "UpdatedAt": facts.get("completed", facts["submitted"])}
        if state == "FAILED":
            out["Error"] = facts["error"]
        return out

    def field(value):
        if value is None:
            return {"isNull": True}
        kind = "booleanValue" if isinstance(value, bool) else "longValue" if isinstance(value, int) else \
            "doubleValue" if isinstance(value, float) else "stringValue"
        return {kind: value if kind != "stringValue" else str(value)}

    def get_statement_result(client, params):
        found = asked("query_results", params["Id"])
        if found is None or found["state"] != "SUCCEEDED":
            raise managed.error("ResourceNotFoundException", "the statement has no result (yet)", "GetStatementResult")
        columns = found["columns"]
        return {"ColumnMetadata": [{"name": c, "label": c} for c in columns],
                "Records": [[field(r[c]) for c in columns] for r in found["rows"]], "TotalNumRows": len(found["rows"])}

    def cancel_statement(client, params):
        status(params["Id"], "CancelStatement")
        asked("query_stop", params["Id"])
        return {"Status": True}

    handlers = {"execute_statement": execute_statement, "describe_statement": describe_statement,
                "get_statement_result": get_statement_result, "cancel_statement": cancel_statement}
    return managed.service("redshift-data", handlers, "in the warehouse's file (.sql)",
                           why="only one SELECT at a time is simulated: no batches, catalog listings, sessions or "
                               "CSV results")


def redshift(world):
    """`redshift`: the management client."""
    return managed.service("redshift", {}, "in the warehouse's file (.sql)", why=_DECLARED)
