-- hours_db.sql : the schema for this database.
-- Why a row for each place: a new week locks it, so two writers take turns, and a question starts from it.
CREATE TABLE places (
    place_id  TEXT  PRIMARY KEY
);
-- Why this key: it finds the two weekdays of one place that a question needs.
CREATE TABLE hours (
    place_id   TEXT     NOT NULL,
    day        INTEGER  NOT NULL,
    start_min  INTEGER  NOT NULL,
    end_min    INTEGER  NOT NULL,
    PRIMARY KEY (place_id, day, start_min, end_min)
);
-- Why this key: a date is closed once, and is found by place and date.
CREATE TABLE closed_days (
    place_id  TEXT  NOT NULL,
    day       TEXT  NOT NULL,
    PRIMARY KEY (place_id, day)
);
