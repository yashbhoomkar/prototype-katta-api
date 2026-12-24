-- issue_db.sql : the schema for this database.
-- Why a row for each repository: it holds the last number, and locking it makes new items of one repository take turns.
CREATE TABLE repos (
    repo         TEXT     PRIMARY KEY,
    last_number  INTEGER  NOT NULL
);
CREATE TABLE items (
    repo      TEXT     NOT NULL,
    number    INTEGER  NOT NULL,
    item_key  TEXT     NOT NULL,
    kind      TEXT     NOT NULL,
    title     TEXT     NOT NULL,
    open      BOOLEAN  NOT NULL,
    PRIMARY KEY (repo, kind, number),
    -- Why unique: it finds the earlier item of a key, and a key cannot make two.
    UNIQUE (repo, item_key)
);
-- Why this index: a page of open items is read in order, without the closed ones.
CREATE INDEX items_open ON items (repo, open, number);
