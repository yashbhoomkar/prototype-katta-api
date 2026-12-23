-- name_db.sql : the schema for this database.
-- Why one row for a name: the key lets only one person have it. A closed name has no person and a time.
CREATE TABLE names (
    name       TEXT  PRIMARY KEY,
    person_id  TEXT,
    free_from  BIGINT
);
-- Why unique: one person has one name, whatever two requests do at once. Rows without a person do not count.
CREATE UNIQUE INDEX names_person ON names (person_id);
