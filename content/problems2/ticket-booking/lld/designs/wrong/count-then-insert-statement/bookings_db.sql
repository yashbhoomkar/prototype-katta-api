-- bookings_db.sql : the schema for this database.
-- Why BIGSERIAL as the primary key: the database hands out each number once, and the booking id is that number.
CREATE TABLE bookings (
    n        BIGSERIAL  PRIMARY KEY,
    show_id  TEXT       NOT NULL,
    seat_id  TEXT       NOT NULL,
    fan_id   TEXT       NOT NULL
);
-- Wrong on purpose: the seat is not unique. The index only keeps the queries fast.
CREATE INDEX bookings_seat ON bookings (show_id, seat_id);
