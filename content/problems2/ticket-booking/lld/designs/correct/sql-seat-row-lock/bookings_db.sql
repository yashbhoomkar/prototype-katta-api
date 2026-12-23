-- bookings_db.sql : the schema for this database.
-- Why BIGSERIAL as the primary key: the database hands out each number once, and the booking id is that number.
-- Why show and seat are unique: one row for each seat is what a booking locks, and that index also gives the map one
-- show's seats in seat_id order.
CREATE TABLE bookings (
    n        BIGSERIAL  PRIMARY KEY,
    show_id  TEXT       NOT NULL,
    seat_id  TEXT       NOT NULL,
    -- Why it may be empty: the row is made before the lock, and gets its fan in the same transaction, so no committed
    -- row is ever without one.
    fan_id   TEXT,
    UNIQUE (show_id, seat_id)
);
