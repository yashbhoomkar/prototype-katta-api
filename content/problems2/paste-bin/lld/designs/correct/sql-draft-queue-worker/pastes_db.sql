-- pastes_db.sql : the schema for this database.
-- Why the id is the primary key: it keeps every id to one paste and indexes the only lookup there is.
CREATE TABLE pastes (
    id     VARCHAR(32)    PRIMARY KEY,
    -- Why two columns: a new text waits in draft until the worker moves it, and one of the two always holds it.
    draft  VARCHAR(10000),
    body   VARCHAR(10000)
);
