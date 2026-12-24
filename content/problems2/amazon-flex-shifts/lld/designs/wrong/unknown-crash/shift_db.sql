-- shift_db.sql : the schema for this database.
CREATE TABLE shifts (
    shift_id   TEXT    PRIMARY KEY,
    starts_at  BIGINT  NOT NULL,
    ends_at    BIGINT  NOT NULL,
    places     INT     NOT NULL,
    taken      INT     NOT NULL
);
-- Why a row for each driver: two requests of one driver wait for it, also when the driver has no booking yet.
CREATE TABLE drivers (
    driver_id  TEXT  PRIMARY KEY
);
-- Why this key and the times: the overlap check reads one driver's bookings and nothing else.
CREATE TABLE bookings (
    driver_id  TEXT    NOT NULL,
    shift_id   TEXT    NOT NULL,
    starts_at  BIGINT  NOT NULL,
    ends_at    BIGINT  NOT NULL,
    PRIMARY KEY (driver_id, shift_id)
);
