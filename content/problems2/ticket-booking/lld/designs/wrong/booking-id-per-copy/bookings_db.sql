-- bookings_db.sql : the schema for this database.
-- Why show and seat are the primary key: the database then refuses a second booking of a seat.
CREATE TABLE bookings (
    n        BIGINT  NOT NULL,
    show_id  TEXT    NOT NULL,
    seat_id  TEXT    NOT NULL,
    fan_id   TEXT    NOT NULL,
    PRIMARY KEY (show_id, seat_id)
);
-- Wrong on purpose: the number of a booking is not unique. The index only keeps the lookup fast.
CREATE INDEX bookings_n ON bookings (n);
