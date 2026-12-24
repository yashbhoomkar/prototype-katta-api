-- dot_db.sql : the schema for this database.
-- Why one row for each person: all apps of a person share one dot.
CREATE TABLE seen (
    person_id  TEXT    PRIMARY KEY,
    -- Why the time and not online or offline: a crashed app changes nothing, the time just gets old.
    at_ms      BIGINT  NOT NULL
);
