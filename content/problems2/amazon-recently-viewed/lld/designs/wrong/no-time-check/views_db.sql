-- views_db.sql : the schema for this database.
-- Why one row for each person: the list is short, so it is read and written whole. The version shows a change in between.
CREATE TABLE lists (
    person_id  TEXT    PRIMARY KEY,
    list_json  TEXT    NOT NULL,
    cleared    BIGINT  NOT NULL,
    version    BIGINT  NOT NULL
);
