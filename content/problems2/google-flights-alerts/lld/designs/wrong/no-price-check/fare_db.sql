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
-- Why: the alerts that a price reaches are one range.
CREATE INDEX alerts_by_limit ON alerts (flight_id, below);
-- Why: the messages of a person are read by the person.
CREATE INDEX alerts_by_person ON alerts (person_id);
