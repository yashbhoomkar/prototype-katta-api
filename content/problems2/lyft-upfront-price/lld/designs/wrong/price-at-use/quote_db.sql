-- quote_db.sql : the schema for this database.
-- Why this key: a fee is set and read by its area.
CREATE TABLE fees (
    area_id  TEXT     PRIMARY KEY,
    cents    INTEGER  NOT NULL
);
-- Why this key: a use names one quote. ride_id is empty until a ride takes it.
CREATE TABLE quotes (
    quote_id     TEXT    PRIMARY KEY,
    total_cents  BIGINT  NOT NULL,
    expires_at   BIGINT  NOT NULL,
    ride_id      TEXT,
    area_id      TEXT,
    ride_cents   BIGINT
);
