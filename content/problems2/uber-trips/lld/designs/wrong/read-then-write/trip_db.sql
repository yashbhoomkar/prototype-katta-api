-- trip_db.sql : the schema for this database.
-- Why a row for each rider: locking it makes the asks of one rider take turns.
CREATE TABLE riders (
    rider_id   TEXT  PRIMARY KEY,
    open_trip  TEXT
);
CREATE TABLE trips (
    trip_id    TEXT  PRIMARY KEY,
    rider_id   TEXT  NOT NULL,
    state      TEXT  NOT NULL,
    -- Why a column for each button: a repeat is known by who pressed it.
    by_accept  TEXT,
    by_start   TEXT,
    by_finish  TEXT,
    by_cancel  TEXT
);
