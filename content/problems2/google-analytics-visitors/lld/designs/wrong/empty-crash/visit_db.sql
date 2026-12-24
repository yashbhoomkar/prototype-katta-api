-- visit_db.sql : the schema for this database.
-- Why the page, then the day: the rows of a range are one stretch of the key. Why one byte for each register: a rank is
-- at most 51.
CREATE TABLE parts (
    page       TEXT     NOT NULL,
    day        TEXT     NOT NULL,
    part       INTEGER  NOT NULL,
    registers  BYTEA    NOT NULL,
    PRIMARY KEY (page, day, part)
);
