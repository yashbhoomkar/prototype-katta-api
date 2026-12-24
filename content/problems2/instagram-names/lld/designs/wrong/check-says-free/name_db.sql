-- name_db.sql : the schema for this database.
-- Why one row for a name: the key lets only one person have it. A closed name has no person and a time.
CREATE TABLE names (
    name       TEXT  PRIMARY KEY,
    person_id  TEXT,
    free_from  BIGINT
);
-- Why a row for each person: a change locks it, so two requests of one person take turns.
CREATE TABLE people (
    person_id  TEXT  PRIMARY KEY,
    name       TEXT
);
