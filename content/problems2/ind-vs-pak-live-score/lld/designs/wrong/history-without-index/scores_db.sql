-- scores_db.sql : the schema for this database.
-- Wrong on purpose: no index on match_id, so the newest score of a match is found by reading every row.
CREATE TABLE score_log (
    id          BIGSERIAL     PRIMARY KEY,
    match_id    VARCHAR(64)   NOT NULL,
    score       VARCHAR(200)  NOT NULL,
    updated_at  BIGINT        NOT NULL
);
