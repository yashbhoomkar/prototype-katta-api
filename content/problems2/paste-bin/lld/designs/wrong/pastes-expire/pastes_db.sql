-- pastes_db.sql : the schema for this database.
-- Why the id is the primary key: it keeps every id to one paste and indexes the only lookup there is.
CREATE TABLE pastes (
    id    VARCHAR(32)    PRIMARY KEY,
    body  VARCHAR(10000) NOT NULL,
    -- Wrong on purpose: a paste is never removed; only a copy may be dropped after a day.
    expires_at  TIMESTAMPTZ    NOT NULL
);
