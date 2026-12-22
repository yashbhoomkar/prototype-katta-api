-- bookings_db.sql : the schema for this database.
-- Why BIGSERIAL as the primary key: the database hands out each number once, and the booking id is that number.
-- Why show and seat are unique: the database then refuses a second booking of a seat.
CREATE TABLE bookings (
    n        BIGSERIAL  PRIMARY KEY,
    show_id  TEXT       NOT NULL,
    seat_id  TEXT       NOT NULL,
    fan_id   TEXT       NOT NULL,
    -- Wrong on purpose: a booking never ends; only a hold would.
    expires_at  TIMESTAMPTZ NOT NULL,
    UNIQUE (show_id, seat_id)
);
