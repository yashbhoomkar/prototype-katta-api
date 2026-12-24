-- fare_db.sql : the schema for this database.
-- Why a row for each flight: it holds the price that counts, and is the lock for a price and a new alert.
CREATE TABLE flights (
    flight_id   TEXT    PRIMARY KEY,
    cents       BIGINT,
    changed_at  BIGINT,
    version     BIGINT  NOT NULL
);
-- Why `fired` is a price version: a job of an earlier price may still replace a later one.
CREATE TABLE alerts (
    alert_id   TEXT    PRIMARY KEY,
    person_id  TEXT    NOT NULL,
    flight_id  TEXT    NOT NULL,
    below      BIGINT  NOT NULL,
    born       BIGINT  NOT NULL,
    fired      BIGINT  NOT NULL,
    cents      BIGINT
);
-- Why a row for each price that counted and has no job yet: written with the price, so a failed send loses nothing.
CREATE TABLE unsent (
    flight_id  TEXT    NOT NULL,
    version    BIGINT  NOT NULL,
    cents      BIGINT  NOT NULL,
    PRIMARY KEY (flight_id, version)
);
-- Why `fired` in the index: the alerts above a price are one range, and those fired earlier are skipped in the index.
CREATE INDEX alerts_by_limit ON alerts (flight_id, below, fired);
-- Why: the messages of a person are read by the person.
CREATE INDEX alerts_by_person ON alerts (person_id);
