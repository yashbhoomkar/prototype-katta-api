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
-- Why: one row says that a day is final.
CREATE TABLE closed (
    day  TEXT  PRIMARY KEY
);
-- Why a copy: the lists of a closed day are read from here and never change.
CREATE TABLE finals (
    country  TEXT    NOT NULL,
    day      TEXT    NOT NULL,
    place    INT     NOT NULL,
    film_id  TEXT    NOT NULL,
    minutes  BIGINT  NOT NULL,
    PRIMARY KEY (country, day, place)
);
-- Why: closing reads all totals of one day, which the primary key (country first) does not find.
CREATE INDEX totals_day ON totals (day, country);
