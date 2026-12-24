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
-- Why a row for each top folder (directly under root): a move or delete counts up those it touches, so two that
-- overlap cannot both be written, and changes in other top folders do not wait for each other.
CREATE TABLE trees (
    top_id   TEXT    PRIMARY KEY,
    version  BIGINT  NOT NULL
);
