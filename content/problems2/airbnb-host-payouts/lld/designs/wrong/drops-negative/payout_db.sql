-- payout_db.sql : the schema for this database.
CREATE TABLE entries (
    host_id    TEXT    NOT NULL,
    day        TEXT    NOT NULL,
    entry_key  TEXT    NOT NULL,
    cents      BIGINT  NOT NULL,
    PRIMARY KEY (host_id, day, entry_key)
);
-- Why this index: the worker reads one day, host by host.
CREATE INDEX entries_day ON entries (day, host_id);
-- Why a row for each host and day: it is what an entry and the worker wait for each other on.
CREATE TABLE host_days (
    day      TEXT  NOT NULL,
    host_id  TEXT  NOT NULL,
    sealed   INT   NOT NULL,
    PRIMARY KEY (day, host_id)
);
CREATE TABLE closed_days (
    day  TEXT  PRIMARY KEY
);
-- Why this key: one payout for each host and day, however often the day is closed.
CREATE TABLE payouts (
    host_id  TEXT    NOT NULL,
    day      TEXT    NOT NULL,
    cents    BIGINT  NOT NULL,
    PRIMARY KEY (host_id, day)
);
