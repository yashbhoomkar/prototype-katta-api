-- bookings_2.sql : the schema of the database that holds half of the shows.
-- Why show and seat are the primary key: the database then refuses a second booking of a seat, and the seats of one
-- show sit together in the index, in seat_id order, for the map.
CREATE TABLE bookings (
    show_id     TEXT        NOT NULL,
    seat_id     TEXT        NOT NULL,
    fan_id      TEXT        NOT NULL,
    booking_id  TEXT        NOT NULL UNIQUE,
    PRIMARY KEY (show_id, seat_id)
);
