-- switch_db.sql : the schema for this database.
-- Why the name is the key: every question is about one switch by its name.
CREATE TABLE switches (
    name     TEXT     PRIMARY KEY,
    percent  INTEGER  NOT NULL,
    version  INTEGER  NOT NULL
);
