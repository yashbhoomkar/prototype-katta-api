-- film_db.sql : the schema for this database.
-- Why this key: a report sent again cannot be counted twice.
CREATE TABLE watches (
    watch_key  TEXT  PRIMARY KEY
);
-- Why one row for each film, country and day: the list is read from these rows, never from the reports.
CREATE TABLE totals (
    country  TEXT    NOT NULL,
    day      TEXT    NOT NULL,
    film_id  TEXT    NOT NULL,
    minutes  BIGINT  NOT NULL,
    PRIMARY KEY (country, day, film_id)
);
-- Why: the first ten of a country and day are then found without sorting all its films.
CREATE INDEX totals_top ON totals (country, day, minutes DESC, film_id);
-- Why parts: every report reads the mark of its day, and one row would take all those reads.
CREATE TABLE closed (
    day   TEXT  NOT NULL,
    part  INT   NOT NULL,
    PRIMARY KEY (day, part)
);
