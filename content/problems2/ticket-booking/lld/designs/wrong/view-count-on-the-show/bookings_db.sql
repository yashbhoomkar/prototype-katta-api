-- bookings_db.sql : the schema for this database.
-- Why BIGSERIAL as the primary key: the database hands out each number once, and the booking id is that number.
-- Why show and seat are unique: the database then refuses a second booking of a seat.
CREATE TABLE bookings (
    n        BIGSERIAL  PRIMARY KEY,
    show_id  TEXT       NOT NULL,
    seat_id  TEXT       NOT NULL,
    fan_id   TEXT       NOT NULL,
    UNIQUE (show_id, seat_id)
);
-- Why: how many times each show's map was opened.
CREATE TABLE show_views (
    show_id  TEXT    PRIMARY KEY,
    views    BIGINT  NOT NULL,
    opened  TIMESTAMPTZ NOT NULL DEFAULT now()
);
