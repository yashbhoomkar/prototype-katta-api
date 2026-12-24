-- table_db.sql : the schema for this database.
CREATE TABLE restaurants (
    restaurant_id  TEXT     PRIMARY KEY,
    name           TEXT     NOT NULL,
    tables         INTEGER  NOT NULL
);
-- Why a row for each hour: one conditional update keeps its count at or below the number of tables.
CREATE TABLE hours (
    restaurant_id  TEXT     NOT NULL,
    slot           TEXT     NOT NULL,
    booked         INTEGER  NOT NULL,
    PRIMARY KEY (restaurant_id, slot)
);
-- Why the unique key: one request_key of a customer makes one booking.
CREATE TABLE reservations (
    reservation_id  TEXT  PRIMARY KEY,
    restaurant_id   TEXT  NOT NULL,
    customer_id     TEXT  NOT NULL,
    request_key     TEXT  NOT NULL,
    slot            TEXT  NOT NULL,
    status          TEXT  NOT NULL,
    UNIQUE (restaurant_id, customer_id, request_key)
);
