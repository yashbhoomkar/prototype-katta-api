-- folder_db.sql : the schema for this database.
-- Why a row for each entry with only its own folder: a move changes one row, however much is below.
CREATE TABLE entries (
    id         TEXT  PRIMARY KEY,
    parent_id  TEXT  NOT NULL,
    name       TEXT  NOT NULL,
    kind       TEXT  NOT NULL,
    -- Why: no name twice in a folder, and the index that a page of a folder is read from.
    UNIQUE (parent_id, name)
);
-- Why one row: every move and delete counts it up, so two that overlap cannot both be written.
CREATE TABLE tree (
    id       INTEGER  PRIMARY KEY,
    version  BIGINT   NOT NULL
);
