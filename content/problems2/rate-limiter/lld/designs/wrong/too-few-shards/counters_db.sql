-- counters_db.sql : the schema for this database.
-- Why the user is the primary key: one row for each user, and the upsert finds it in that index.
-- Why TEXT: any text is a user id (problem.yaml).
CREATE TABLE call_counts (
    user_id     TEXT     PRIMARY KEY,
    started_ms  BIGINT   NOT NULL,
    calls       INTEGER  NOT NULL
);
