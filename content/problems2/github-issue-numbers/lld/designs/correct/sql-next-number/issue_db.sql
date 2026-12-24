-- issue_db.sql : the schema for this database.
-- Why the key repo and number: two writers cannot take one number.
CREATE TABLE items (
    repo      TEXT     NOT NULL,
    number    INTEGER  NOT NULL,
    item_key  TEXT     NOT NULL,
    kind      TEXT     NOT NULL,
    title     TEXT     NOT NULL,
    open      BOOLEAN  NOT NULL,
    PRIMARY KEY (repo, number),
    -- Why unique: it finds the earlier item of a key, and a key cannot make two.
    UNIQUE (repo, item_key)
);
-- Why this index: a page of open items is read in order, without the closed ones.
CREATE INDEX items_open ON items (repo, open, number);
