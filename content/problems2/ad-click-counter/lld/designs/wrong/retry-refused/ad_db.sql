-- ad_db.sql : the schema for this database.
CREATE TABLE seen (click_id TEXT PRIMARY KEY);
-- Why the key: a click_id is counted once.
CREATE TABLE clicks (
    click_id  TEXT    PRIMARY KEY,
    ad_id     TEXT    NOT NULL,
    minute    BIGINT  NOT NULL
);
-- Why a row for each partition of the stream: the workers of a busy ad then do not wait for one row.
CREATE TABLE minutes (
    ad_id   TEXT     NOT NULL,
    minute  BIGINT   NOT NULL,
    part    INTEGER  NOT NULL,
    n       BIGINT   NOT NULL,
    PRIMARY KEY (ad_id, minute, part)
);
CREATE TABLE totals (
    ad_id  TEXT     NOT NULL,
    part   INTEGER  NOT NULL,
    n      BIGINT   NOT NULL,
    PRIMARY KEY (ad_id, part)
);
