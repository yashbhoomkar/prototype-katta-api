-- place_db.sql : the schema for this database.
-- Why one row for each driver: only the newest place matters.
CREATE TABLE places (
    driver_id  TEXT              PRIMARY KEY,
    lat        DOUBLE PRECISION  NOT NULL,
    lng        DOUBLE PRECISION  NOT NULL,
    sent_at    BIGINT            NOT NULL,
    -- Why the arrival time too: a place counts for 2 minutes from when it came in, whatever the phone's clock says.
    came_ms    BIGINT            NOT NULL
);
