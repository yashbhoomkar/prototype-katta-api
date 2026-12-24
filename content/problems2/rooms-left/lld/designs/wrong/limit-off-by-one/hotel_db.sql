-- hotel_db.sql : the schema for this database.
-- Why one row for each hotel and night: a booking locks only that row, and the search reads it by its key.
CREATE TABLE nights (
    hotel_id  TEXT  NOT NULL,
    night     TEXT  NOT NULL,
    rooms     INT   NOT NULL,
    booked    INT   NOT NULL,
    PRIMARY KEY (hotel_id, night)
);
-- Why this key: a booking_key can take one room only, whichever server gets the repeat.
CREATE TABLE bookings (
    hotel_id     TEXT  NOT NULL,
    night        TEXT  NOT NULL,
    booking_key  TEXT  NOT NULL,
    PRIMARY KEY (hotel_id, night, booking_key)
);
