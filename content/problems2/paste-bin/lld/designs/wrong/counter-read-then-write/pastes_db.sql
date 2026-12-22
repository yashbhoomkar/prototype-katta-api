-- pastes_db.sql : the schema for this database.
-- Why the id is the primary key: it keeps every id to one paste and indexes the only lookup there is.
CREATE TABLE pastes (
    id    VARCHAR(32)    PRIMARY KEY,
    n     INTEGER        NOT NULL,
    body  VARCHAR(10000) NOT NULL
);
-- Why: the highest number is read through an index, so only the race is wrong.
CREATE INDEX pastes_n_idx ON pastes (n);
