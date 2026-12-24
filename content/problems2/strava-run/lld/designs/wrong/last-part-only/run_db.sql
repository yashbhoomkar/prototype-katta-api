-- run_db.sql : the schema for this database.
-- Why a row for each run: it holds the sum and the finished mark, and a part and the finish take turns on it.
CREATE TABLE runs (
    run_id     TEXT     PRIMARY KEY,
    runner_id  TEXT     NOT NULL,
    metres     BIGINT   NOT NULL,
    finished   BOOLEAN  NOT NULL
);
-- Why this key: a part is stored once, and the parts of one run lie together.
CREATE TABLE parts (
    run_id   TEXT     NOT NULL,
    part_no  INTEGER  NOT NULL,
    metres   INTEGER  NOT NULL,
    PRIMARY KEY (run_id, part_no)
);
