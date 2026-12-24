-- line_db.sql : the schema for this database.
-- Why a row for each restaurant: joining and calling lock it, so they happen one at a time.
CREATE TABLE restaurants (
    restaurant_id  TEXT  PRIMARY KEY
);
-- Why a serial key: a later group gets a larger number, which is the order of the line.
CREATE TABLE guests (
    seq            BIGSERIAL  PRIMARY KEY,
    guest_id       TEXT       NOT NULL UNIQUE,
    restaurant_id  TEXT       NOT NULL,
    name           TEXT       NOT NULL,
    people         INTEGER    NOT NULL,
    state          TEXT       NOT NULL DEFAULT 'waiting'
);
-- Why this index: it gives the waiting groups of one restaurant in order.
CREATE INDEX guests_line ON guests (restaurant_id, state, seq);
