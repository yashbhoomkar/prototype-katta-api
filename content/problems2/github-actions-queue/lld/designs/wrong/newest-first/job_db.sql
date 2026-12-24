-- job_db.sql : the schema for this database.
-- Why seq: the order in which jobs arrived, which the clocks of many servers cannot give.
CREATE TABLE jobs (
    seq         BIGSERIAL         PRIMARY KEY,
    job_id      TEXT              NOT NULL UNIQUE,
    pool_id     TEXT              NOT NULL,
    job_key     TEXT              NOT NULL,
    done        BOOLEAN           NOT NULL,
    held_until  DOUBLE PRECISION  NOT NULL,
    take_id     TEXT
);
-- Why unique: one job_key is one job of a pool, also when two requests send it at once.
CREATE UNIQUE INDEX jobs_key ON jobs (pool_id, job_key);
-- Why: a take walks the open jobs of one pool, oldest first.
CREATE INDEX jobs_open ON jobs (pool_id, done, seq);
-- Why a row for each take: an old take must still be told that the job was handed out again.
CREATE TABLE takes (
    take_id  TEXT  PRIMARY KEY,
    job_id   TEXT  NOT NULL
);
