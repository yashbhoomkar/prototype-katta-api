-- split_db.sql : the schema for this database.
-- Why `cents` empty until the finish: a split with a fare is closed. Why yes_count is kept: a look reads one row.
CREATE TABLE splits (
    split_id   TEXT    PRIMARY KEY,
    trip_id    TEXT    NOT NULL UNIQUE,
    owner      TEXT    NOT NULL,
    yes_count  BIGINT  NOT NULL,
    cents      BIGINT
);
-- Why `place`: the parts are listed in the order of the friends.
CREATE TABLE friends (
    split_id  TEXT     NOT NULL,
    place     BIGINT   NOT NULL,
    friend    TEXT     NOT NULL,
    said_yes  BOOLEAN  NOT NULL,
    PRIMARY KEY (split_id, friend)
);
