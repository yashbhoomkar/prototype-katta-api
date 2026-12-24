-- lock_db.sql : the schema for this database.
-- Why one row for each account: its row is what tries at the same moment wait for.
CREATE TABLE accounts (
    account       TEXT              PRIMARY KEY,
    wrong         INT               NOT NULL,
    locked_until  DOUBLE PRECISION  NOT NULL
);
CREATE TABLE addresses (
    address        TEXT              PRIMARY KEY,
    -- Why the times as text: at most 20 numbers, always read and written together.
    times          TEXT              NOT NULL,
    blocked_until  DOUBLE PRECISION  NOT NULL
);
