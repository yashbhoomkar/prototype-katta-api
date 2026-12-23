-- counters_db.sql : the schema for this database.
-- Why the user is the primary key: one row for each user, and the upsert finds it in that index.
-- Wrong on purpose: any text is a user id, however long.
CREATE TABLE call_counts (
    user_id     VARCHAR(64) PRIMARY KEY,
    started_ms  BIGINT   NOT NULL,
    calls       INTEGER  NOT NULL
);
