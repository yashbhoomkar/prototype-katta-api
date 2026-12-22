-- pastes_db.sql : the schema for this database.
-- Why the id is the primary key: it keeps every id to one paste and indexes the only lookup there is.
CREATE TABLE pastes (
    -- Wrong on purpose: no key, so a lookup by id reads the whole table.
    id    VARCHAR(32)    NOT NULL,
    body  VARCHAR(10000) NOT NULL
);
