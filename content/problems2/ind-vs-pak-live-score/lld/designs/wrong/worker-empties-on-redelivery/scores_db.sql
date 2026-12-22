-- scores_db.sql : the schema for this database.
-- Why the match is the primary key: one row a match, and the only lookup there is uses it.
CREATE TABLE scores (
    match_id    VARCHAR(64)   PRIMARY KEY,
    score       VARCHAR(200),
    -- Why: a new score waits here until the worker publishes it.
    pending     VARCHAR(200),
    updated_at  BIGINT        NOT NULL
);
