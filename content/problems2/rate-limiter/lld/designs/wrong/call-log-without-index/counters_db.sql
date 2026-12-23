-- counters_db.sql : the schema for this database.
-- Wrong on purpose: no index, so each count reads every call ever made.
CREATE TABLE call_log (
    user_id  TEXT    NOT NULL,
    at_ms    BIGINT  NOT NULL
);
