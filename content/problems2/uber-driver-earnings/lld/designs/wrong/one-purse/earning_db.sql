-- earning_db.sql : the schema for this database.
-- Why this key: a driver's trip is one row, so a repeated report cannot be counted twice.
CREATE TABLE earnings (
    driver_id  TEXT     NOT NULL,
    trip_id    TEXT     NOT NULL,
    day        TEXT     NOT NULL,
    cents      INTEGER  NOT NULL,
    PRIMARY KEY (driver_id, trip_id)
);
-- Why driver then day: a day or a week of one driver is one short range of this index.
CREATE INDEX earnings_by_day ON earnings (driver_id, day);
