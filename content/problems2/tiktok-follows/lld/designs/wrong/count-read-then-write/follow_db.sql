-- follow_db.sql : the schema for this database.
-- Why a row for each person: the limit of 5000 is checked under its lock.
CREATE TABLE people (
    person_id  TEXT     PRIMARY KEY,
    following  INTEGER  NOT NULL
);
-- Why a row for each creator: 30 million followers cannot be counted on each look.
CREATE TABLE creators (
    creator_id  TEXT     PRIMARY KEY,
    followers   INTEGER  NOT NULL,
    -- Why a number that only grows: it orders the followers, which the clocks of many servers cannot.
    seq         BIGINT   NOT NULL
);
-- Why this key: one pair is one row, found by one lookup.
CREATE TABLE follows (
    person_id   TEXT    NOT NULL,
    creator_id  TEXT    NOT NULL,
    at          BIGINT  NOT NULL,
    PRIMARY KEY (person_id, creator_id)
);
-- Why this index: a page is 100 rows in the order of the index, however many followers there are.
CREATE INDEX follows_newest ON follows (creator_id, at DESC, person_id DESC);
