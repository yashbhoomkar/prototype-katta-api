-- lock_db.sql : the schema for this database.
-- Why one row for each name: whoever locks the row decides alone about that name.
CREATE TABLE locks (
    name      TEXT    PRIMARY KEY,
    owner     TEXT    NOT NULL,
    -- Why it is never reset: a new holding must get a higher number than every one before.
    number    BIGINT  NOT NULL,
    -- Why milliseconds since 1970: the end is compared with the time of each request. 0 means given back.
    until_ms  BIGINT  NOT NULL
);
